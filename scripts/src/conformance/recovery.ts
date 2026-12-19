import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { signalProcess } from "../core/process/group-ending.ts";
import { eventsFile } from "../core/events/events.ts";
import { waitForFile } from "../core/disk/files.ts";
import { isSameProcess, readLock } from "../core/process/lock.ts";
import { gone, until, WAIT_MS } from "./waits.ts";
import { turnFiles } from "../core/thread-store/turns.ts";
import { TurnId } from "../core/primitives/ids.ts";
import {
  ClauseFailed,
  expectOk,
  judge,
  launches,
  loggedEvents,
  notClaimed,
  probe,
  required,
  startThread,
  stdinWith,
  type Check,
} from "./clause.ts";
import { readSession } from "../core/thread-store/store.ts";
import { KIT_ENV, type Fact } from "./protocol.ts";

// C13-C15: a runner that dies, an event log cut mid-line, and the child's environment.

/** The server recorded collecting the cut session after the cut and before the next prompt. */
export const collectedBeforeNext = (
  facts: readonly Fact[],
  at: {
    readonly cutAt: number;
    readonly next: string;
    readonly session: string | undefined;
    readonly server: number | undefined;
  },
): boolean => {
  const nextAt = facts.findIndex((fact) => fact.kind === "stdin" && fact.text.includes(at.next));
  return facts
    .slice(at.cutAt, nextAt < 0 ? facts.length : nextAt)
    .some(
      (fact) => fact.kind === "resume" && fact.session === at.session && fact.pid === at.server,
    );
};

export const lost: Check = async (kit) => {
  const bench = kit.bench("lost", { modes: ["hold"] });
  const prompt = probe("lost");
  const thread = await startThread(kit, bench, { prompt });
  const held = await waitForFile(bench.held, WAIT_MS);
  const lock = await readLock(bench.dir(thread));
  const runner = lock?.pid;
  if (!held || runner === undefined || !(await isSameProcess(runner, lock?.started_at))) {
    throw new ClauseFailed("no held turn with a live runner of this kit");
  }
  // This kit started the runner through the SDK and reads its pid from the thread's own lock.
  const shared = kit.surface?.shared_server === true;
  // A runner's record of its harness is written by that runner alone (core/process/child.ts), so a reply
  // still on its way when the runner dies dies with it, and only that reply names the server's
  // turn. On a shared server the cut therefore falls once the held turn's record names the turn
  // the server started for its prompt (when its server names it).
  const raw = turnFiles(bench.dir(thread), TurnId("t0001")).raw;
  const serverTurn = bench
    .facts()
    .find((fact) => fact.kind === "settings" && fact.prompt?.includes(prompt) === true);
  const named = serverTurn?.kind === "settings" ? serverTurn.turn : undefined;
  const started = () =>
    Promise.resolve(
      named !== undefined && existsSync(raw) && readFileSync(raw, "utf8").includes(named),
    );
  if (shared && named !== undefined && !(await until(started, [dirname(raw)], WAIT_MS))) {
    throw new ClauseFailed("the held turn's start never reached its runner's record");
  }
  // A replacement collects the cut turn by resuming the session it ran in, which only a persisted
  // session ref names: on a shared server the cut falls once that ref is persisted, never before.
  const persisted = async () => (await readSession(bench.dir(thread))) !== undefined;
  if (shared && !(await until(persisted, [bench.dir(thread)], WAIT_MS))) {
    throw new ClauseFailed("the held turn's session ref was never persisted");
  }
  // The session the cut turn ran in, taken before the cut: the witness must name this one.
  const session = await readSession(bench.dir(thread));
  signalProcess(runner, "SIGKILL");
  // The cut is where the runner is gone: a resume the server recorded before then collected
  // nothing for a replacement, so only facts after this index may witness the collection.
  const deadline = Date.now() + WAIT_MS;
  while (!(await gone(runner))) {
    if (Date.now() > deadline) throw new ClauseFailed("the cut runner did not die");
    await Bun.sleep(10);
  }
  const cutAt = bench.facts().length;
  // A relay turn runs on its device, not under the runner: once its send was confirmed a new
  // runner collects it, so nothing local may keep holding it. Whether the dead runner recorded
  // that confirmation is a race, and both of its outcomes are right.
  // A shared server holds the turn itself, so it must be collected, never lost.
  const relay = shared || kit.driver.capabilities.placement === "relay";
  if (relay) bench.release();
  const next = probe("after lost");
  expectOk(
    await bench.client.thread_send({ thread, message: next, delivery: "follow_up" }),
    "send",
  );
  const cut = await bench.result(thread, "t0001");
  bench.release();
  const after = await bench.result(thread, "t0002");
  const collected = relay && cut?.status === "success";
  // On a shared server the replacement must have collected the cut turn from the server, which
  // the server records; a success reached by prompting again or by chance has no such record.
  // The replacement finishes the cut turn before it sends the next one, so the record must come
  // before the next prompt in the facts: one written after that collected nothing for this turn.
  const resumed = collectedBeforeNext(bench.facts(), {
    cutAt,
    next,
    session: session?.id,
    server: bench.server_pid,
  });
  return judge(
    [
      [!shared || resumed, "the cut turn was not collected through a resume on the server"],
      [
        shared ? collected : cut?.status === "lost" || collected,
        `the cut turn ended ${cut?.status ?? "never"}`,
      ],
      [stdinWith(bench.facts(), prompt).length === 1, "the cut turn was not sent exactly once"],
      [
        after?.status === "success",
        `the next turn ended ${after?.status ?? "never"}${after?.error === undefined || after.error === "" ? "" : `: ${after.error}`}`,
      ],
      [stdinWith(bench.facts(), next).length === 1, "the next turn did not run exactly once"],
    ],
    collected
      ? "the cut turn was collected from its device and the next one ran"
      : "the cut turn is lost and the next one ran",
  );
};

export const seq: Check = async (kit) => {
  const bench = kit.bench("seq");
  const thread = await startThread(kit, bench, { prompt: probe("seq one") });
  const one = required(await bench.result(thread, "t0001"), "the first turn");
  const restarted = await bench.idle(thread);
  appendFileSync(eventsFile(bench.dir(thread)), '{"seq":99,"turn_');
  expectOk(
    await bench.client.thread_send({ thread, message: probe("seq two"), delivery: "follow_up" }),
    "send",
  );
  const two = required(await bench.result(thread, "t0002"), "the second turn");
  const quiet = await bench.idle(thread);
  const seqs = loggedEvents(bench.dir(thread)).map((event) => event.seq);
  // A failed turn still logs contiguous events, so contiguity across the restart proves recovery
  // only when both turns ran.
  return judge(
    [
      [one.status === "success", `the first turn ended ${one.status}`],
      [two.status === "success", `the second turn ended ${two.status}`],
      [restarted && quiet, "a runner did not exit"],
      [seqs.length >= 4, `only ${seqs.length} events for two turns`],
      [seqs.every((value, index) => value === index + 1), `seq runs ${seqs.join(",")}`],
    ],
    `seq 1..${seqs.length} across the restart`,
  );
};

const CALLER_MARKER = "HARNESS_KIT_CALLER_MARKER";
const ATTACHED =
  "the surface attaches to a server it did not start; a caller's env must not reach it";

// A server the surface attaches to was started by someone else, so the scrub list has nothing
// to act on; what must hold instead is that nothing of the caller's env reaches that server.
const attachedEnv: Check = async (kit) => {
  const bench = kit.bench("env", { env: { [CALLER_MARKER]: "1" } });
  const thread = await startThread(kit, bench, { prompt: probe("env") });
  const result = required(await bench.result(thread, "t0001"), "the turn");
  const served = launches(bench.facts()).filter((launch) => launch.pid === bench.server_pid);
  const leaked = served.some((launch) => launch.env_keys.includes(CALLER_MARKER));
  // The server's recorded names must hold one it was given, or an empty list proves nothing.
  const recorded = served.every((launch) => launch.env_keys.includes(KIT_ENV.record));
  const judged = judge(
    [
      [result.status === "success", `the turn ended ${result.status}`],
      [served.length > 0, "the server recorded no conversation"],
      [recorded, "the server's recorded environment lacks the kit's own names"],
      [!leaked, `${CALLER_MARKER}, given only to the caller, reached the server`],
    ],
    ATTACHED,
  );
  return judged.verdict === "pass" ? { verdict: "not_applicable", detail: ATTACHED } : judged;
};

export const env: Check = async (kit) => {
  if (kit.attached === true) return attachedEnv(kit);
  const scrub = kit.driver.scrub_env ?? [];
  if (scrub.length === 0) return notClaimed("the driver scrubs no names");
  const names = scrub.map((pattern) =>
    pattern.endsWith("*") ? `${pattern.slice(0, -1)}KIT_PROBE` : pattern,
  );
  const bench = kit.bench("env", { env: Object.fromEntries(names.map((name) => [name, "1"])) });
  const thread = await startThread(kit, bench, { prompt: probe("env") });
  const result = required(await bench.result(thread, "t0001"), "the turn");
  const started = launches(bench.facts());
  const leaked = started.flatMap((launch) => launch.env_keys.filter((key) => names.includes(key)));
  return judge(
    [
      [result.status === "success", `the turn ended ${result.status}`],
      [
        started.length > 0 && started.every((launch) => launch.env_keys.includes(KIT_ENV.record)),
        "the harness did not record its environment names",
      ],
      [leaked.length === 0, `scrubbed names reached the harness: ${leaked.join(", ")}`],
    ],
    `none of ${names.join(", ")} reached the harness`,
  );
};
