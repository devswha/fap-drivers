import type {
  HarnessEvent,
  SpawnCommand,
  ThreadContext,
  TurnIo,
} from "../../src/driver/contract.ts";
import type { Frame } from "../../src/driver/specs.ts";
import { ioFor, type scriptedChild } from "./scripted-rpc.ts";

// The frames below are the ones agy 1.5.17's `agy acp` sent in a recorded run: the same method
// names, update kinds, stop reasons and usage fields.
export const SESSION = "0f0e0d0c-0000-4000-8000-agyacptest01";
export const THREAD: ThreadContext = {
  thread: "th1",
  binary: "agy",
  cwd: "/work",
  model: "gemini-4-neon-high",
  preset: "full-access",
  add_dirs: [],
  extra_args: [],
  env: { PATH: process.env["PATH"] },
};
export const turn = (message: string) => ({
  turn_id: "t0001",
  message,
  model: "gemini-4-neon-high",
});
export const USAGE = {
  inputTokens: 18696,
  outputTokens: 20,
  cachedReadTokens: 5,
  cachedWriteTokens: 0,
  thoughtTokens: 18,
  totalTokens: 18716,
};

export const update = (sessionUpdate: string, rest: Frame): Frame => ({
  jsonrpc: "2.0",
  method: "session/update",
  params: { sessionId: SESSION, update: { sessionUpdate, ...rest } },
});
export const chunk = (kind: string, text: string) =>
  update(kind, { content: { type: "text", text } });

export type Engine = {
  /** What the stand-in answers a prompt with before the prompt's reply; `undefined` holds it. */
  readonly turn?: (out: (frame: Frame) => void) => Frame | undefined;
  readonly fail?: Readonly<Record<string, string>>;
};

// A stand-in for `agy acp`: it answers every request the way the real server does.
export const acpEngine =
  ({ turn: play, fail = {} }: Engine) =>
  (frame: Frame, out: (frame: Frame) => void): void => {
    const method = frame["method"];
    if (typeof method !== "string" || frame["id"] === undefined) return;
    const reply = (result: Frame) => out({ jsonrpc: "2.0", id: frame["id"], result });
    const refused = fail[method];
    if (refused !== undefined) {
      out({ jsonrpc: "2.0", id: frame["id"], error: { code: -32000, message: refused } });
      return;
    }
    switch (method) {
      case "initialize":
        return reply({ protocolVersion: 1, agentCapabilities: { loadSession: true } });
      case "session/new":
      case "session/resume":
        return reply({ sessionId: SESSION });
      case "session/prompt": {
        const result = play?.(out);
        if (result !== undefined) reply(result);
        return;
      }
      default:
        return reply({});
    }
  };

export const spawned: SpawnCommand[] = [];
export const ioWith = (
  child: ReturnType<typeof scriptedChild>,
  events: HarnessEvent[],
  extra = {},
) => {
  const io: TurnIo = {
    ...ioFor(child.handle, events),
    spawn: (command) => {
      spawned.push(command);
      return child.handle;
    },
    ...extra,
  };
  return io;
};
export const requests = (child: ReturnType<typeof scriptedChild>) =>
  child.sent.filter((frame) => typeof frame["method"] === "string");
export const methods = (child: ReturnType<typeof scriptedChild>) =>
  requests(child).map((frame) => frame["method"]);
export const paramsOf = (child: ReturnType<typeof scriptedChild>, method: string) =>
  requests(child).find((frame) => frame["method"] === method)?.["params"];
