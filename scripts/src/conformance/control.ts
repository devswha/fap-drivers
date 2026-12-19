import { readdirSync } from "node:fs";
import type { Sent } from "../../sdk.ts";
import { asText, readJson, waitForFile } from "../core/disk/files.ts";
import { readTurns } from "../core/thread-store/turns.ts";
import type { Bench } from "./bench.ts";
import { gone, WAIT_MS } from "./waits.ts";
import {
  expectOk,
  judge,
  launches,
  localReceipt,
  notClaimed,
  probe,
  startThread,
  stdinWith,
  type Check,
  type Kit,
} from "./clause.ts";
import type { Fact } from "./protocol.ts";

// C05-C08: stopping a turn, the order of queued turns, and steers during and after a turn.

// The bench's own server outlives every turn by design; only what a runner started is judged.
const survivors = async (facts: readonly Fact[], server?: number): Promise<number[]> => {
  const pids = [
    ...launches(facts).filter((launch) => launch.in_process !== true),
    ...facts.filter((fact) => fact.kind === "probe"),
  ]
    .map((fact) => fact.pid)
    .filter((pid) => pid !== server);
  const alive = await Promise.all(pids.map(async (pid) => ((await gone(pid)) ? [] : [pid])));
  return alive.flat();
};

const receiptOf = (sent: Sent): string =>
  "turn_id" in sent ? `${sent.delivery} ${sent.turn_id}` : `${sent.delivery} ${sent.status}`;

// A steer whose fate the harness tells only later is answered pending at send time; what it
// became is in the receipt the runner writes once it knows.
const finalReceipt = async (sent: Sent): Promise<string> => {
  if (!("status" in sent) || sent.status !== "pending") return receiptOf(sent);
  if (!(await waitForFile(sent.receipt_path, WAIT_MS))) return "steer pending";
  const json = await readJson(sent.receipt_path);
  return `${asText(json?.["delivery"]) ?? "?"} ${asText(json?.["turn_id"]) ?? asText(json?.["status"]) ?? "?"}`;
};

const turnStatuses = async (bench: Bench, thread: string): Promise<string> =>
  (await readTurns(bench.dir(thread))).states.map((state) => state.status).join(",");

export const interrupt: Check = async (kit) => {
  const bench = kit.bench("interrupt", { modes: ["hold"] });
  const thread = await startThread(kit, bench, { prompt: probe("interrupt running") });
  const held = await waitForFile(bench.held, WAIT_MS);
  const queued = probe("interrupt queued");
  expectOk(
    await bench.client.thread_send({ thread, message: queued, delivery: "follow_up" }),
    "send",
  );
  const before = expectOk(
    await bench.client.thread_interrupt({ thread, turn_id: "t0002" }),
    "interrupt the queued turn",
  );
  const during = expectOk(await bench.client.thread_interrupt({ thread }), "interrupt");
  bench.release();
  const quiet = await bench.idle(thread);
  const facts = bench.facts();
  const left = await survivors(facts, bench.server_pid);
  return judge(
    [
      [held, "the harness never held the turn"],
      [!before.interrupted, "the named interrupt canceled the queued turn"],
      [stdinWith(facts, queued).length === 1, "the preserved queued turn did not run exactly once"],
      [during.status === "interrupted", `the running turn ended ${during.status ?? "never"}`],
      [quiet, "the runner did not exit after the interrupt"],
      [left.length === 0, `harness processes survived the interrupt: ${left.join(", ")}`],
    ],
    "the running turn stopped and the queued turn ran once with no survivors",
  );
};

export const fifo: Check = async (kit) => {
  const bench = kit.bench("fifo", { modes: ["hold"] });
  const thread = await startThread(kit, bench, {});
  const [a, b] = [probe("fifo a"), probe("fifo b")];
  const sent = await Promise.all(
    [a, b].map((message) => bench.client.thread_send({ thread, message })),
  );
  for (const result of sent) expectOk(result, "send");
  const held = await waitForFile(bench.held, WAIT_MS);
  bench.release();
  const results = [await bench.result(thread, "t0001"), await bench.result(thread, "t0002")];
  const quiet = await bench.idle(thread);
  const slots = (await readTurns(bench.dir(thread))).states.map((state) => state.request.message);
  const facts = bench.facts();
  const reached = slots.map((message) =>
    facts.findIndex((fact) => fact.kind === "stdin" && fact.text.includes(message)),
  );
  const runners = readdirSync(bench.dir(thread)).filter((name) => /^runner\.\d+\.json$/.test(name));
  return judge(
    [
      [held, "the harness never held the first turn"],
      [results.every((result) => result?.status === "success"), "a queued turn did not succeed"],
      [quiet, "the runner did not exit"],
      [runners.length === 1, `${runners.length} runners started for two sends`],
      [
        reached.length === 2 &&
          reached.every((at) => at >= 0) &&
          (reached[0] ?? 0) < (reached[1] ?? 0),
        `the harness read the turns out of slot order: ${reached.join(", ")}`,
      ],
    ],
    "one runner ran both turns in slot order",
  );
};

const refusedSteer = async (kit: Kit): Promise<boolean> => {
  const bench = kit.bench("steer");
  const thread = await startThread(kit, bench, {});
  const sent = await bench.client.thread_send({
    thread,
    message: probe("steer"),
    delivery: "steer",
  });
  return sent.kind === "error" && sent.error.code === "unsupported";
};

export const steer: Check = async (kit) => {
  if (!kit.driver.capabilities.steer) {
    return (await refusedSteer(kit))
      ? notClaimed("a steer is refused unsupported")
      : {
          verdict: "fail",
          detail: "a steer to a driver without steer was not refused unsupported",
        };
  }
  const bench = kit.bench("steer", { modes: ["hold"] });
  const thread = await startThread(kit, bench, { prompt: probe("steer target") });
  const held = await waitForFile(bench.held, WAIT_MS);
  const text = probe("steer");
  const sent = localReceipt(
    expectOk(
      await bench.client.thread_send({
        thread,
        message: text,
        delivery: "steer",
      }),
      "steer",
    ),
  );
  bench.release();
  const result = await bench.result(thread, "t0001");
  const quiet = await bench.idle(thread);
  const seen = stdinWith(bench.facts(), text).length;
  return judge(
    [
      [held, "the harness never held the turn"],
      [receiptOf(sent) === "steer t0001", `the steer was receipted ${receiptOf(sent)}`],
      [result?.status === "success", `the steered turn ended ${result?.status ?? "never"}`],
      [quiet, "the runner did not exit"],
      [seen === 1, `the steer reached the harness ${seen} times`],
      [(await turnStatuses(bench, thread)) === "success", "the steer also ran as a turn"],
    ],
    "the steer reached the running turn once",
  );
};

export const late: Check = async (kit) => {
  if (!kit.driver.capabilities.steer) return notClaimed("the driver claims no steer");
  const after = kit.bench("late");
  const settled = await startThread(kit, after, { prompt: probe("late target") });
  await after.result(settled, "t0001");
  const quiet = await after.idle(settled);
  const lateText = probe("late");
  const lateSent = localReceipt(
    expectOk(
      await after.client.thread_send({ thread: settled, message: lateText, delivery: "steer" }),
      "late steer",
    ),
  );
  await after.result(settled, "t0002");
  await after.idle(settled);
  const refusing = kit.bench("declined", { modes: ["hold", "ignore_steer"] });
  const running = await startThread(kit, refusing, { prompt: probe("declined target") });
  const held = await waitForFile(refusing.held, WAIT_MS);
  const declinedText = probe("declined");
  const declined = localReceipt(
    expectOk(
      await refusing.client.thread_send({
        thread: running,
        message: declinedText,
        delivery: "steer",
      }),
      "declined steer",
    ),
  );
  refusing.release();
  const declinedAs = await finalReceipt(declined);
  await refusing.result(running, "t0002");
  await refusing.idle(running);
  return judge(
    [
      [quiet, "the first turn's runner did not exit"],
      [
        receiptOf(lateSent) === "follow_up t0002",
        `a late steer was receipted ${receiptOf(lateSent)}`,
      ],
      [stdinWith(after.facts(), lateText).length === 1, "the late steer did not run exactly once"],
      [
        (await turnStatuses(after, settled)) === "success,success",
        "the late steer is not one turn",
      ],
      [held, "the harness never held the turn"],
      [declinedAs === "follow_up t0002", `a declined steer was receipted ${declinedAs}`],
      [
        stdinWith(refusing.facts(), declinedText).length === 2,
        "a declined steer was not offered once and then run once",
      ],
      [
        (await turnStatuses(refusing, running)) === "success,success",
        "the declined steer is not one turn",
      ],
    ],
    "a late or declined steer ran as exactly one turn in its slot",
  );
};
