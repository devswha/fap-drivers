// Speaks FAP (src/driver-kit/fap-spec.ts) on stdin and stdout for an agent that knows nothing of it:
// the agent runs in a herdr-core terminal, a message goes in with `hc send --wait`, the turn ends
// when herdr-core sees the agent stop working, and the answer is what the screen shows after the
// message. Run as `bun hc-terminal.ts -- <agent argv>`; the spec's `wire: "terminal"` does that.
import { asText, isRecord } from "../core/disk/files.ts";
import {
  hcTerminalGet,
  hcTerminalInterrupt,
  hcTerminalRead,
  hcTerminalRun,
  hcTerminalSend,
  hcTerminalWait,
} from "../core/fleet/hc-client.ts";
import { existingHcSocket } from "../core/fleet/hc-socket.ts";
import { linesOf } from "../link/pipe.ts";
import { readAnswer } from "./screen.ts";
import { verifiedHc } from "./terminal-owner.ts";
import { terminalName } from "./terminal-name.ts";
import {
  acceptsInput,
  afterDialog,
  json,
  startTerminal,
  statusOf,
  type Frame,
} from "./terminal-start.ts";

// Bun may drop the `--` before the agent's argv, so it is skipped only when present.
const mode = process.argv[2];
const interactive =
  mode === "--interactive" ? "new" : mode === "--interactive-resume" ? "resume" : undefined;
const given = process.argv.slice(interactive === undefined ? 2 : 3);
const agent = given[0] === "--" ? given.slice(1) : given;
const thread = process.env["FAP_THREAD"] ?? Bun.randomUUIDv7();
const name = terminalName(thread);
const TURN_WAIT_S = 1800;
const HISTORY_LINES = 400;

const emit = (frame: Frame): void => {
  process.stdout.write(`${JSON.stringify(frame)}\n`);
};

const numberFlag = (args: readonly string[], flag: string): number | undefined => {
  const index = args.indexOf(flag);
  if (index < 0) return undefined;
  const parsed = Number(args[index + 1]);
  return Number.isFinite(parsed) ? parsed : undefined;
};

const stringFlag = (args: readonly string[], flag: string): string | undefined => {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
};

const positionalArgs = (args: readonly string[]): string[] => {
  const out: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (arg === "--") {
      out.push(...args.slice(i + 1));
      break;
    }
    if (arg === "--lines" || arg === "--timeout" || arg === "--name" || arg === "--cwd") {
      i += 1;
      continue;
    }
    if (arg.startsWith("-")) continue;
    out.push(arg);
  }
  return out;
};

const hcViaSocket = async (
  socket: string,
  args: readonly string[],
): Promise<{ code: number; out: string }> => {
  const [verb = "", ...rest] = args;
  const caller = process.env["HC_TERMINAL_ID"] || undefined;
  try {
    switch (verb) {
      case "get": {
        const target = positionalArgs(rest)[0] ?? "";
        const res = await hcTerminalGet(socket, target, AbortSignal.timeout(5000));
        return { code: 0, out: JSON.stringify(res) };
      }
      case "read": {
        const target = positionalArgs(rest)[0] ?? "";
        const lines = numberFlag(rest, "--lines");
        const res = await hcTerminalRead(socket, target, lines);
        const out = res.text === "" || res.text.endsWith("\n") ? res.text : `${res.text}\n`;
        return { code: 0, out };
      }
      case "run": {
        const dash = rest.indexOf("--");
        const flags = dash >= 0 ? rest.slice(0, dash) : rest;
        const argv = dash >= 0 ? rest.slice(dash + 1) : [];
        const cwd = stringFlag(flags, "--cwd");
        const target = stringFlag(flags, "--name") ?? "";
        const labels: Record<string, string> = {};
        for (const [at, word] of flags.entries()) {
          if (word !== "--label") continue;
          const pair = flags[at + 1] ?? "";
          const sep = pair.indexOf("=");
          if (sep > 0) labels[pair.slice(0, sep)] = pair.slice(sep + 1);
        }
        const res = await hcTerminalRun(socket, {
          labels,
          name: target,
          argv,
          ...(cwd === undefined ? {} : { cwd }),
          no_notify: flags.includes("--no-notify"),
          outlive_parent: flags.includes("--outlive-parent"),
          rm: flags.includes("--rm"),
          wait: false,
          ...(caller === undefined ? {} : { caller }),
        });
        return { code: 0, out: JSON.stringify(res) };
      }
      case "send": {
        const [target = "", text = ""] = positionalArgs(rest);
        const timeout = numberFlag(rest, "--timeout");
        const wait = rest.includes("--wait");
        const res = await hcTerminalSend(socket, target, text, {
          wait,
          ...(timeout === undefined ? {} : { timeout }),
          ...(caller === undefined ? {} : { caller }),
        });
        return { code: 0, out: JSON.stringify(res) };
      }
      case "wait": {
        const target = positionalArgs(rest)[0] ?? "";
        const timeout = numberFlag(rest, "--timeout");
        const res = await hcTerminalWait(socket, target, timeout);
        return { code: 0, out: JSON.stringify(res) };
      }
      case "interrupt": {
        const target = positionalArgs(rest)[0] ?? "";
        const res = await hcTerminalInterrupt(socket, target);
        return { code: 0, out: JSON.stringify(res) };
      }
      default:
        return { code: 1, out: `unsupported hc verb: ${verb}` };
    }
  } catch (error) {
    return { code: 1, out: error instanceof Error ? error.message : String(error) };
  }
};

const socket = existingHcSocket(process.env);
const rawHc = async (...args: string[]): Promise<{ code: number; out: string }> => {
  if (socket !== undefined) return hcViaSocket(socket, args);
  const bin = Bun.which("hc");
  if (bin === null) return { code: 127, out: "hc is not on PATH.\n" };
  const child = Bun.spawn([bin, ...args], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { code, out: `${out}${err}` };
};

type Dispatch = {
  aborted: boolean;
  sent: boolean;
  interrupt?: ReturnType<typeof rawHc>;
};
let active: Dispatch | undefined;

const hc = verifiedHc(
  thread,
  process.env["FAP_TERMINAL_DIR"],
  (...args) => {
    // The ownership check awaits terminal.get. Commit only after it returns,
    // with no await between checking cancellation and entering the transport.
    if (args[0] === "send") {
      if (!active || active.aborted) return Promise.resolve({ code: 1, out: "interrupted" });
      active.sent = true;
    }
    return rawHc(...args);
  },
  process.env["FAP_TERMINAL_RESUME"] === "1",
);

type Waited = { readonly ended: boolean; readonly status: string; readonly failed?: string };

// `hc send --wait` and `hc wait` answer one JSON object whose `wait` says whether the turn
// ended and how; a wait that only checked in has `ended: false`.
const waitedOf = (code: number, out: string): Waited => {
  if (code !== 0) return { ended: true, status: "error", failed: out.trim() };
  const answer = json(out);
  const wait = isRecord(answer["wait"]) ? answer["wait"] : answer;
  // The status on process loss can be the last word reported before exit.
  const reason = wait["reason"];
  if (reason === "exit") {
    const signal = wait["signal"];
    const exit = wait["exit_code"];
    const detail =
      typeof signal === "number"
        ? `signal ${signal}`
        : typeof exit === "number"
          ? `code ${exit}`
          : "program lost";
    return { ended: true, status: "exit", failed: `terminal agent exited (${detail})` };
  }
  if (
    reason === "message" ||
    reason === "timeout" ||
    reason === "not_started" ||
    reason === "output"
  )
    return { ended: false, status: "waiting" };
  // Older status replies can omit the reason but not the completion flag.
  if (typeof wait["ended"] !== "boolean" || (reason !== undefined && reason !== "status"))
    return { ended: true, status: "unverified", failed: "unrecognized terminal wait result" };
  return { ended: wait["ended"], status: asText(wait["status"]) ?? "unverified" };
};

const dialog = (dispatch: Dispatch) =>
  afterDialog(
    name,
    { hc, pause: Bun.sleep },
    (text) => emit({ type: "notice", text }),
    () => dispatch.aborted,
  );
const held = (aborted: boolean, state?: string): void =>
  emit({
    type: "turn_ended",
    status: aborted ? "interrupted" : "error",
    ...(aborted ? { undispatched: true } : {}),
    error: `No message sent. Check terminal ${name} (${state ?? "unverified"}).`,
  });

const turn = async (id: string, message: string, dispatch: Dispatch): Promise<void> => {
  emit({ type: "ack", id, status: "active" });
  emit({ type: "session", id: name });
  if (interactive) {
    const state = await dialog(dispatch);
    if (dispatch.aborted || !acceptsInput(state)) {
      held(dispatch.aborted, state);
      return;
    }
  }
  const before = await hc("read", name, "--lines", String(HISTORY_LINES));
  if (dispatch.aborted) {
    held(true);
    return;
  }
  if (interactive) {
    const state = asText((await statusOf(hc, name))["state"]);
    if (dispatch.aborted || before.code !== 0 || !acceptsInput(state)) {
      held(dispatch.aborted, state);
      return;
    }
  }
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
  if (!dispatch.sent) {
    held(dispatch.aborted);
    return;
  }
  let waited = waitedOf(sent.code, sent.out);
  for (;;) {
    if (interactive && dispatch.aborted) break;
    if (interactive && waited.status === "blocked") {
      const state = await dialog(dispatch);
      if (state !== "working" || dispatch.aborted) {
        waited = { ended: true, status: state ?? "unknown" };
        break;
      }
    } else if (waited.ended) break;
    const again = await hc("wait", name, "--json", "--timeout", String(TURN_WAIT_S));
    waited = waitedOf(again.code, again.out);
  }
  dispatch.sent = false;
  // Never leave an interrupt in flight when the next prompt is admitted.
  if (dispatch.interrupt) await dispatch.interrupt;
  if (interactive && (dispatch.aborted || !acceptsInput(waited.status))) {
    emit({
      type: "turn_ended",
      status: dispatch.aborted ? "interrupted" : "error",
      error: `Check interactive terminal ${name} (${waited.status}). Do not resend the message.`,
    });
    return;
  }
  const read = async (lines: number) => (await hc("read", name, "--lines", String(lines))).out;
  const response = await readAnswer(before.out, message, read, HISTORY_LINES);
  if (response !== "") emit({ type: "assistant", text: response });
  let failure = waited.failed;
  if (!dispatch.aborted && failure === undefined && !acceptsInput(waited.status)) {
    const status = await statusOf(hc, name);
    failure = `the agent stopped ${waited.status}: ${asText(status["msg"]) ?? ""}`;
  }
  if (dispatch.aborted) emit({ type: "turn_ended", status: "interrupted", response });
  else if (failure !== undefined) {
    emit({ type: "turn_ended", status: "error", error: failure, response });
  } else emit({ type: "turn_ended", status: "success", response });
};

// The terminal outlives this bridge: the next runner of the thread checks its receipt and the agent
// keeps its conversation. thread_close ends it (fapDriver's close_thread).
for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) {
  process.once(signal, () => process.exit(0));
}

const handle = async (frame: Frame): Promise<void> => {
  const id = typeof frame["id"] === "string" ? frame["id"] : "";
  switch (frame["type"]) {
    case "hello": {
      const failed = await startTerminal(name, agent, process.cwd(), {
        hc,
        pause: Bun.sleep,
        ...(interactive === undefined ? {} : { interactive }),
      });
      if (failed === undefined) emit({ type: "ready", id });
      else {
        process.stderr.write(`terminal ${name} not ready: ${failed}\n`);
        process.exit(1);
      }
      return;
    }
    case "prompt": {
      if (active) {
        emit({ type: "ack", id, status: "rejected", reason: "terminal busy" });
        return;
      }
      active = { sent: false, aborted: false };
      try {
        await turn(id, typeof frame["message"] === "string" ? frame["message"] : "", active);
      } finally {
        active = undefined;
      }
      return;
    }
    case "steer":
      emit({ type: "ack", id, status: "not_applied" });
      return;
    case "abort":
      if (!active || active.aborted) return;
      active.aborted = true;
      if (active.sent) active.interrupt = hc("interrupt", name);
      return;
    default:
      return;
  }
};

// A turn runs while later frames (an abort) are still read, so frames are not awaited in order.
const pending: Promise<void>[] = [];
for await (const line of linesOf(Bun.stdin.stream())) {
  if (line.trim() === "") continue;
  const frame = json(line);
  if (Object.keys(frame).length === 0) process.stderr.write(`not a FAP frame: ${line}\n`);
  else pending.push(handle(frame));
}
await Promise.all(pending);
