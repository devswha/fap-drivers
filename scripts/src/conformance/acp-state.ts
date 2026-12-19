import { existsSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { signalProcess } from "../core/child.ts";
import { isRecord } from "../core/files.ts";
import { TurnId } from "../core/ids.ts";
import { readLock } from "../core/lock.ts";
import { turnFiles } from "../core/turns.ts";
import { acpBench, calls, onV2, paramsOf, resumable } from "./acp-kit.ts";
import {
  ClauseFailed,
  expectOk,
  judge,
  probe,
  required,
  startThread,
  type Check,
  type Kit,
} from "./clause.ts";
import { gone, until, WAIT_MS } from "./waits.ts";

// A15-STATE: on v2 a turn ends at the `idle` state, its prompt carries the turn's idempotency key,
// and a turn whose runner died after the agent finished it is collected through session/status,
// with the answer the dead runner logged, and never prompted again.

type Conditions = (readonly [boolean, string])[];
type AcpBench = ReturnType<typeof acpBench>;

/**
 * Kills the runner that holds the thread, and waits until it is gone. Answers the runner's agent,
 * which the kill leaves running.
 */
const cutRunner = async (bench: AcpBench, thread: string): Promise<number | undefined> => {
  const lock = await readLock(bench.dir(thread));
  const runner = lock?.pid;
  if (runner === undefined) throw new ClauseFailed("no runner holds the turn");
  signalProcess(runner, "SIGKILL");
  if (!(await until(() => gone(runner), [bench.dir(thread)], WAIT_MS))) {
    throw new ClauseFailed("the cut runner did not die");
  }
  return lock?.child_pid;
};

const idle = async (kit: Kit): Promise<Conditions> => {
  const bench = acpBench(kit, "state", { caps: resumable(kit) });
  const thread = await startThread(kit, bench, { prompt: probe("state") });
  const turn = required(await bench.result(thread, "t0001"), "the turn");
  const sent = paramsOf(calls(bench.facts(), "session/prompt").at(-1));
  const states: unknown[] = [];
  for await (const event of bench.client.events({
    thread,
    replay: true,
    until_idle: true,
    vocabulary: 2,
  }))
    if (isRecord(event) && event["kind"] === "state") states.push(event["state"]);
  return [
    [
      turn.status === "success" && turn.harness_status === "end_turn",
      `the turn ended ${turn.status}`,
    ],
    [
      typeof sent["idempotencyKey"] === "string" && sent["idempotencyKey"].endsWith(":t0001"),
      "the prompt carried no idempotency key of its turn",
    ],
    [states.at(-1) === "idle", `the states were ${JSON.stringify(states)}`],
  ];
};

const prompted = (bench: AcpBench, said: string): number =>
  calls(bench.facts(), "session/prompt").filter((frame) =>
    JSON.stringify(paramsOf(frame)["prompt"]).includes(said),
  ).length;

// The agent holds its idle state after its answer (`hold_reply`); the runner is cut once its record
// holds that answer, so the turn is done at the agent and only its end is unseen. The next turn is
// sent once the released agent has exited: a runner that finds the dead runner's agent still
// running ends it and writes the cut turn `lost`, since that agent may still be finishing a turn
// whose end no record will hold (core/recover.ts).
const recovered = async (kit: Kit): Promise<Conditions> => {
  const caps = { session: { status: {} } };
  const bench = acpBench(kit, "recover", { caps }, ["hold_reply"]);
  const said = probe("recover");
  const thread = await startThread(kit, bench, { prompt: said });
  const raw = turnFiles(bench.dir(thread), TurnId("t0001")).raw;
  const answered = () =>
    Promise.resolve(existsSync(raw) && readFileSync(raw, "utf8").includes(`acp: ${said}`));
  if (!(await until(answered, [dirname(raw)], WAIT_MS))) {
    throw new ClauseFailed("the agent's answer never reached its runner's record");
  }
  const agent = await cutRunner(bench, thread);
  if (agent === undefined) throw new ClauseFailed("the runner recorded no agent");
  bench.release();
  if (!(await until(() => gone(agent), [bench.dir(thread)], WAIT_MS))) {
    throw new ClauseFailed("the released agent never exited");
  }
  const next = probe("after recover");
  expectOk(
    await bench.client.thread_send({ thread, message: next, delivery: "follow_up" }),
    "send",
  );
  const cut = required(await bench.result(thread, "t0001"), "the cut turn");
  const after = required(await bench.result(thread, "t0002"), "the next turn");
  return [
    [
      cut.status === "success" && cut.harness_status === "end_turn",
      `the cut turn ended ${cut.status} ${String(cut.harness_status)}: ${cut.error ?? "no error"}`,
    ],
    [cut.response.includes(`acp: ${said}`), "the cut turn lost the answer its runner logged"],
    [calls(bench.facts(), "session/status").length >= 1, "session/status was never asked"],
    [prompted(bench, said) === 1, "the cut turn was not prompted exactly once"],
    [after.status === "success", `the next turn ended ${after.status}`],
  ];
};

// A prompt that never reached the agent: turn one ends, the runner of turn two is cut while the
// agent leaves its session/resume unanswered (\`stall\`), so turn two's prompt is never sent. The
// agent's snapshot still says turn one's \`idle\` and \`end_turn\`, which says nothing of turn two.
const unaccepted = async (kit: Kit): Promise<Conditions> => {
  const caps = { session: { status: {} } };
  const bench = acpBench(kit, "unaccepted", { caps, stall: "session/resume" });
  const thread = await startThread(kit, bench, { prompt: probe("first") });
  required(await bench.result(thread, "t0001"), "the first turn");
  await bench.idle(thread);
  const never = probe("never sent");
  expectOk(
    await bench.client.thread_send({ thread, message: never, delivery: "follow_up" }),
    "send",
  );
  // The release file's `.held` sibling, as the stand-in names its `.stalled` one.
  const marker = bench.held.replace(/\.held$/, ".stalled");
  if (!(await until(() => Promise.resolve(existsSync(marker)), [dirname(marker)], WAIT_MS))) {
    throw new ClauseFailed("the agent was never asked to resume");
  }
  await cutRunner(bench, thread);
  const next = probe("after unaccepted");
  expectOk(
    await bench.client.thread_send({ thread, message: next, delivery: "follow_up" }),
    "send",
  );
  const lost = required(await bench.result(thread, "t0002"), "the cut turn");
  const after = required(await bench.result(thread, "t0003"), "the next turn");
  return [
    [lost.status === "lost", `a turn whose prompt never reached the agent ended ${lost.status}`],
    [prompted(bench, never) === 0, "the cut turn's prompt was sent after all"],
    [after.status === "success", `the turn after it ended ${after.status}`],
  ];
};

export const state: Check = async (kit) => {
  if (!onV2(kit))
    return { verdict: "pass", detail: "v1 has no session state: its prompt reply ends a turn" };
  return judge(
    [...(await idle(kit)), ...(await recovered(kit)), ...(await unaccepted(kit))],
    "on v2 a turn ends at idle with its key; a cut turn the agent accepted is collected, one it never saw is lost",
  );
};
