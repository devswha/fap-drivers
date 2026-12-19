#!/usr/bin/env bun
import {
  BAD_JSON_ANSWER,
  FAIL_TEXT,
  holdReply,
  holdTurn,
  KIT_USAGE,
  modesOf,
  recordFact,
  recordLaunch,
  TWO_JSON_ANSWER,
} from "../../src/conformance/protocol.ts";

// An agent that knows only FAP (src/driver-kit/fap-spec.ts), the way a third party would write one,
// following the conformance protocol in src/conformance/protocol.ts.
const env = process.env;
const modes = modesOf(env);

const emit = (frame: object): void => {
  process.stdout.write(`${JSON.stringify(frame)}\n`);
};

const answer = (message: string): string => {
  if (modes.has("two_json")) return TWO_JSON_ANSWER;
  if (modes.has("bad_json")) return BAD_JSON_ANSWER;
  return `fap: ${message}`;
};

recordLaunch(env, process.argv.slice(2));
if (modes.has("fail")) {
  process.stderr.write(FAIL_TEXT);
  process.exit(3);
}
const session = env["FAP_SESSION"] ?? crypto.randomUUID();

type Turn = { readonly steers: string[]; readonly abort: () => void; aborted: boolean };
let active: Turn | undefined;

const run = async (id: string, message: string): Promise<void> => {
  const { promise, resolve } = Promise.withResolvers<void>();
  const turn: Turn = { steers: [], abort: resolve, aborted: false };
  active = turn;
  emit({ type: "ack", id, status: "active" });
  emit({ type: "session", id: session });
  await holdTurn(env, promise);
  active = undefined;
  if (turn.aborted) {
    emit({ type: "turn_ended", status: "interrupted" });
    return;
  }
  const text = `${answer(message)}${turn.steers.map((steer) => ` steer: ${steer}`).join("")}`;
  emit({ type: "assistant", text });
  emit({ type: "usage", ...KIT_USAGE });
  // FAP has no finish query: the turn's last frame is the reply the kit may hold.
  await holdReply(env);
  emit({ type: "turn_ended", status: "success", response: text });
};

for await (const line of console) {
  if (line.trim() === "") continue;
  recordFact(env, { kind: "stdin", text: line });
  const frame: unknown = JSON.parse(line);
  if (typeof frame !== "object" || frame === null) continue;
  const field = (name: string): string => {
    const value: unknown = Reflect.get(frame, name);
    return typeof value === "string" ? value : "";
  };
  const id = field("id");
  switch (field("type")) {
    case "hello":
      recordFact(env, { kind: "ready" });
      emit({ type: "ready", id });
      break;
    case "prompt":
      void run(id, field("message"));
      break;
    case "steer": {
      const applied = active !== undefined && !modes.has("ignore_steer");
      if (applied) active?.steers.push(field("message"));
      emit({ type: "ack", id, status: applied ? "applied" : "not_applied" });
      break;
    }
    case "abort":
      if (active !== undefined) {
        active.aborted = true;
        active.abort();
      }
      break;
    default:
      emit({ type: "notice", text: `unknown frame ${line}` });
  }
}
