import { pollThread } from "../../src/core/calls/follow.ts";
import { runThread } from "../../src/core/turn-runner/runner.ts";
import { asWriter } from "../../src/core/process/writers.ts";
import { helloOf } from "../../src/link/gate.ts";
import { dropVolatile, learn } from "../../src/link/record.ts";
import { connect } from "../../sdk.ts";
import { isRecord } from "../../src/core/disk/files.ts";

// One SDK call in a process of its own, so a test can pause it (pause-at.ts) while other
// processes work the thread: `writer-call.ts <home> <op> <params json>`, env from this process.
// It prints the call's result as JSON. `learn` is no SDK call: it writes what a hello taught about
// a device into the caller's link record (link/record.ts), from `{ device, hello, at }`; nor is
// `dropVolatile`, which keeps only the host id of that record, as an install does, from `{ device }`.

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
if (op === "learn") {
  const hello = isRecord(args) && isRecord(args["hello"]) ? helloOf(args["hello"]) : undefined;
  if (!isRecord(args) || hello === undefined)
    throw new TypeError("learn takes { device, hello, at }");
  const at = Date.parse(String(args["at"]));
  await learn(client.settings, String(args["device"]), hello, () => at);
  process.exit(0);
}
if (op === "dropVolatile") {
  await dropVolatile(client.settings, String(isRecord(args) ? args["device"] : ""));
  process.exit(0);
}
if (op !== "events" && typeof call !== "function") throw new TypeError(`no call ${op}`);
const answer: unknown =
  op === "events"
    ? await followed(isRecord(args) ? String(args["thread"]) : "")
    : await Reflect.apply(call, target, [args]);
console.log(JSON.stringify(answer));
