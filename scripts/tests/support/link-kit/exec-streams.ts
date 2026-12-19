import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { appendFile } from "node:fs/promises";
import { join } from "node:path";
import { eventsFile } from "../../../src/core/events/events.ts";
import { ThreadId } from "../../../src/core/primitives/ids.ts";
import { threadPath } from "../../../src/core/thread-store/store.ts";
import { quote, type Transport } from "../../../src/device/reach.ts";
import { linkTo } from "../../../src/link/link.ts";
import { settle } from "../virtual-clock.ts";
import { replyLines, type Kit } from "./kit.ts";
import { endOf, firstWatchLine, seqOf, startLostNotice } from "./stream-reads.ts";

// L14 to L16 and L18 on the per-call route, over both reaches it takes: ssh, where a subscription
// is one live `stream events`, and herdr-core, where it is a chain of short `stream poll` reads,
// each printed only once it has ended.

const TRANSPORTS: readonly Transport[] = ["ssh", "hc"];
const SAFE_SIGNAL = join(import.meta.dir, "..", "safe-signal.ts");

const fromSeqs = (log: string): (number | undefined)[] =>
  existsSync(log)
    ? readFileSync(log, "utf8")
        .split("\n")
        .flatMap((line) => (line === "" ? [] : [Number(/--from-seq (\d+)/.exec(line)?.[1])]))
        .map((seq) => (Number.isNaN(seq) ? undefined : seq))
    : [];

// The ssh reach with its first `cuts` event streams each cut after `keep` lines, as a link lost
// mid-stream: what the far end wrote after them never arrives, and the far end is stopped. Each
// stream's command line is logged, so a clause reads the start every redial asked for.
export const cutStream = ({ rig, reach }: Kit, keep: number, cuts = 1) => {
  const log = join(rig.base, "streams.log");
  const fifo = quote(join(rig.base, "stream-cut.fifo"));
  const PATH = reach.program(
    "ssh",
    `fake=${quote(join(rig.base, "reach-bin", "ssh"))}
case " $* " in
*" events "*)
  printf '%s\\n' "$*" >>${quote(log)}
  if [ "$(wc -l <${quote(log)})" -le ${cuts} ]; then
    mkfifo ${fifo}
    "$fake" "$@" >${fifo} &
    exec 3<${fifo}
    kept=0
    while [ "$kept" -lt ${keep} ] && IFS= read -r line <&3; do
      printf '%s\\n' "$line"
      kept=$((kept + 1))
    done
    bun ${quote(SAFE_SIGNAL)} "$!" SIGTERM
    rm -f ${fifo}
    exit 255
  fi
  ;;
esac
exec "$fake" "$@"`,
  );
  const streams = () => fromSeqs(log);
  return { settings: reach.client({ PATH }).settings, redials: () => streams().slice(1), streams };
};

// The herdr-core reach with its second read cut at once (fake-reach.sh FAKE_REACH_CUT), as a link
// lost between two reads of the chain. Each read's command line is logged.
const cutPoll = ({ rig, reach }: Kit) => {
  const log = join(rig.base, "polls.log");
  const PATH = reach.program(
    "hc",
    `case " $* " in *" poll "*) printf '%s\\n' "$*" >>${quote(log)} ;; esac
exec ${quote(join(rig.base, "reach-bin", "hc"))} "$@"`,
  );
  const cut = join(rig.base, "poll-cut");
  const client = reach.client({ PATH, FAP_DRIVERS_TRANSPORT: "hc", FAKE_REACH_CUT: cut });
  return { settings: client.settings, reads: () => fromSeqs(log) };
};

export const execStreamClauses = (kit: () => Kit) => {
  for (const transport of TRANSPORTS)
    test(`L14 [exec over ${transport}] the first value of a subscription is the cursor`, async () => {
      const { reach, stored } = kit();
      const thread = await stored(reach.there.settings.stateDir, 3);
      const settings = reach.client({ FAP_DRIVERS_TRANSPORT: transport }).settings;
      const link = linkTo(settings, "peer");
      const params = { thread, all_scope: true, from_seq: 2, until_idle: true };

      const [first] = await Array.fromAsync(link.subscribe(params));
      await link.close();

      expect(first).toEqual({ kind: "cursor", seq: 1 });
    });

  test("L15 [exec over ssh] a reach that dies after seq 4 was handed over is redialled from seq 5, with no repeat and no gap", async () => {
    const current = kit();
    const thread = await current.stored(current.reach.there.settings.stateDir, 9);
    const { settings, redials } = cutStream(current, 5);
    const link = linkTo(settings, "peer");
    const seqs: (number | undefined)[] = [];
    for await (const value of link.subscribe({ thread, all_scope: true, replay: true })) {
      seqs.push(seqOf(value));
      if (seqs.at(-1) === 9) break;
    }
    await link.close();

    expect({ asked: redials(), seqs }).toEqual({
      asked: [5],
      seqs: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
    });
  });

  test("L15 [exec over hc] a read chain cut after seq 4 was handed over is redialled from seq 5, with no repeat and no gap", async () => {
    const current = kit();
    const state = current.reach.there.settings.stateDir;
    const thread = await current.stored(state, 4);
    const { settings, reads } = cutPoll(current);
    const link = linkTo(settings, "peer");
    const values = link.subscribe({ thread, all_scope: true, replay: true });
    const iterator = values[Symbol.asyncIterator]();
    const seqs: (number | undefined)[] = [];
    const pull = async (): Promise<void> => {
      const next = await iterator.next();
      if (next.done === true) throw new Error("the subscription ended");
      seqs.push(seqOf(next.value));
    };
    for (let taken = 0; taken < 5; taken += 1) await pull();
    // The thread goes on after the first read answered; the read after it is cut.
    await appendFile(eventsFile(threadPath(state, ThreadId(thread))), replyLines(5, 9));
    while (seqs.at(-1) !== 9) await pull();
    await iterator.return?.();
    await link.close();

    expect({ reads: reads(), seqs }).toEqual({
      reads: [undefined, 5, 5],
      seqs: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
    });
  });

  for (const transport of TRANSPORTS)
    test(`L16 [exec over ${transport}] a reach cut before the cursor with no start ends with cursor_unknown, and watch --all prints one notice`, async () => {
      const { reach, rig, stored } = kit();
      const thread = await stored(reach.there.settings.stateDir, 2);
      // Each stand-in reach drops its first event stream at once, before the far end said anything.
      const dropping = (file: string) =>
        reach.client({ FAP_DRIVERS_TRANSPORT: transport, FAKE_REACH_DROP: join(rig.base, file) })
          .settings;
      const link = linkTo(dropping("dropped"), "peer");
      const ended = await endOf(link.subscribe({ thread, all_scope: true }));
      await link.close();
      const lines = await firstWatchLine(dropping("watch-dropped"), "peer", thread);

      expect({ ended, lines }).toEqual({ ended: "cursor_unknown", lines: startLostNotice("peer") });
    });

  for (const transport of TRANSPORTS)
    test(`L18 [exec over ${transport}] return() on one iterator ends that subscription only, and its pending next() resolves done`, async () => {
      const { reach, stored } = kit();
      const state = reach.there.settings.stateDir;
      const threads = [await stored(state, 1), await stored(state, 1)];
      const link = linkTo(reach.client({ FAP_DRIVERS_TRANSPORT: transport }).settings, "peer");
      const [first, second] = threads.map((thread) =>
        link.subscribe({ thread, all_scope: true, replay: true })[Symbol.asyncIterator](),
      );
      if (first === undefined || second === undefined)
        throw new Error("two subscriptions expected");
      for (const iterator of [first, second])
        for (let taken = 0; taken < 2; taken += 1) await iterator.next();
      const pending = first.next();
      let other = "pending";
      void second.next().then(() => (other = "settled"));

      await first.return?.();

      const done = await pending;
      await settle();
      const seen = { done, other };
      await second.return?.();
      await link.close();
      expect(seen).toEqual({ done: { done: true, value: undefined }, other: "pending" });
    });
};
