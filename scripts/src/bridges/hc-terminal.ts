// Speaks FAP (src/driver/fap-spec.ts) on stdin and stdout for an agent that knows nothing of it:
// the agent runs in a herdr-core terminal, a message goes in with `hc send --wait`, the turn ends
// when herdr-core sees the agent stop working, and the answer is what the screen shows after the
// message. Run as `bun hc-terminal.ts -- <agent argv>`; the spec's `wire: "terminal"` does that.
import { asText, isRecord } from "../core/files.ts";
import { readAnswer } from "./screen.ts";
import { terminalName } from "./terminal-name.ts";
import { json, startTerminal, statusOf, type Frame } from "./terminal-start.ts";

// Bun may drop the `--` before the agent's argv, so it is skipped only when present.
const given = process.argv.slice(2);
const agent = given[0] === "--" ? given.slice(1) : given;
const thread = process.env["FAP_THREAD"] ?? Bun.randomUUIDv7();
const name = terminalName(thread);
const TURN_WAIT_S = 1800;
const HISTORY_LINES = 400;

const emit = (frame: Frame): void => {
  process.stdout.write(`${JSON.stringify(frame)}\n`);
};

const hc = async (...args: string[]): Promise<{ code: number; out: string }> => {
  const child = Bun.spawn(["hc", ...args], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { code, out: `${out}${err}` };
};

type Waited = { readonly ended: boolean; readonly status: string; readonly failed?: string };

// `hc send --wait` and `hc wait` answer one JSON object whose `wait` says whether the turn
// ended and how; a wait that only checked in has `ended: false`.
const waitedOf = (code: number, out: string): Waited => {
  if (code !== 0) return { ended: true, status: "error", failed: out.trim() };
  const answer = json(out);
  const wait = isRecord(answer["wait"]) ? answer["wait"] : answer;
  return { ended: wait["ended"] === true, status: asText(wait["status"]) ?? "" };
};

let aborted = false;

const turn = async (id: string, message: string): Promise<void> => {
  aborted = false;
  emit({ type: "ack", id, status: "active" });
  emit({ type: "session", id: name });
  const before = await hc("read", name, "--lines", String(HISTORY_LINES));
  // After `--` a message that starts with "-" is text, not an option of hc's.
  const sent = await hc(
    "send",
    "--wait",
    "--json",
    "--timeout",
    String(TURN_WAIT_S),
    "--",
    name,
    message,
  );
  let waited = waitedOf(sent.code, sent.out);
  while (!waited.ended) {
    const again = await hc("wait", name, "--json", "--timeout", String(TURN_WAIT_S));
    waited = waitedOf(again.code, again.out);
  }
  const read = async (lines: number) => (await hc("read", name, "--lines", String(lines))).out;
  const response = await readAnswer(before.out, message, read, HISTORY_LINES);
  if (response !== "") emit({ type: "assistant", text: response });
  if (aborted) emit({ type: "turn_ended", status: "interrupted", response });
  else if (
    waited.failed !== undefined ||
    waited.status === "error" ||
    waited.status === "blocked"
  ) {
    const why =
      waited.failed ??
      `the agent stopped ${waited.status}: ${asText((await statusOf(hc, name))["msg"]) ?? ""}`;
    emit({ type: "turn_ended", status: "error", error: why, response });
  } else emit({ type: "turn_ended", status: "success", response });
};

// The terminal outlives this bridge: the next runner of the thread finds it by name and the agent
// keeps its conversation. thread_close ends it (fapDriver's close_thread).
for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) {
  process.once(signal, () => process.exit(0));
}

const handle = async (frame: Frame): Promise<void> => {
  const id = typeof frame["id"] === "string" ? frame["id"] : "";
  switch (frame["type"]) {
    case "hello": {
      const failed = await startTerminal(name, agent, process.cwd(), { hc, pause: Bun.sleep });
      if (failed === undefined) emit({ type: "ready", id });
      else {
        process.stderr.write(`terminal ${name} not ready: ${failed}\n`);
        process.exit(1);
      }
      return;
    }
    case "prompt":
      await turn(id, typeof frame["message"] === "string" ? frame["message"] : "");
      return;
    case "steer":
      emit({ type: "ack", id, status: "not_applied" });
      return;
    case "abort":
      aborted = true;
      await hc("interrupt", name);
      return;
    default:
      return;
  }
};

// A turn runs while later frames (an abort) are still read, so frames are not awaited in order.
const pending: Promise<void>[] = [];
let rest = "";
for await (const chunk of Bun.stdin.stream()) {
  const lines = (rest + new TextDecoder().decode(chunk)).split("\n");
  rest = lines.pop() ?? "";
  for (const line of lines) {
    if (line.trim() === "") continue;
    const frame = json(line);
    if (Object.keys(frame).length === 0) process.stderr.write(`not a FAP frame: ${line}\n`);
    else pending.push(handle(frame));
  }
}
await Promise.all(pending);
