import { pollThread } from "../../src/core/follow.ts";
import { runThread } from "../../src/core/runner.ts";
import { asWriter } from "../../src/core/writers.ts";
import { connect } from "../../sdk.ts";
import { isRecord } from "../../src/core/files.ts";

// One SDK call in a process of its own, so a test can pause it (pause-at.ts) while other
// processes work the thread: `writer-call.ts <home> <op> <params json>`, env from this process.
// It prints the call's result as JSON.

const [home, op, params] = process.argv.slice(2);
if (home === undefined || op === undefined || params === undefined) {
  throw new TypeError("usage: writer-call.ts <home> <op> <params json>");
}
const client = connect({ env: { ...process.env }, home });
const args: unknown = JSON.parse(params);
const followed = async (thread: string): Promise<string[]> => {
  const kinds: string[] = [];
  for await (const event of client.events({ thread, until_idle: true, all_scope: true })) {
    kinds.push(event.kind);
  }
  return kinds;
};
const target =
  process.env["CALL_DEVICE"] === undefined ? client : client.device(process.env["CALL_DEVICE"]);
const call = Reflect.get(target, op);
const thread = isRecord(args) ? String(args["thread"]) : "";
if (op === "exit-writer") await asWriter(thread, () => process.exit(0));
if (op === "runner") {
  await runThread(thread, { generation: Number(isRecord(args) && args["generation"]) });
  process.exit(0);
}
if (op === "poll") {
  console.log(
    JSON.stringify(
      await pollThread(client.settings, { thread, until_idle: true, replay: true }, 0),
    ),
  );
  process.exit(0);
}
if (op !== "events" && typeof call !== "function") throw new TypeError(`no call ${op}`);
const answer: unknown =
  op === "events"
    ? await followed(isRecord(args) ? String(args["thread"]) : "")
    : await Reflect.apply(call, target, [args]);
console.log(JSON.stringify(answer));
