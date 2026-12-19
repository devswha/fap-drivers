import type {
  HarnessEvent,
  SpawnCommand,
  ThreadContext,
  TurnIo,
} from "../../src/driver-kit/contract.ts";
import type { Frame } from "../../src/driver-kit/specs.ts";
import { TurnId } from "../../src/core/primitives/ids.ts";
import { narrate } from "../../src/core/events/narrate.ts";
import { ioFor, type scriptedChild } from "./scripted-rpc.ts";

// The frames below are the ones agy's `agy acp` sent in recorded runs: the same method names,
// update kinds, stop reasons and usage fields (1.5.17), and the same capabilities, models, modes
// and options its initialize and session/new answer with (1.5.18, read on a Linux build box).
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
  hide: [],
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

export const AGY_CAPABILITIES = {
  loadSession: true,
  promptCapabilities: { image: true, audio: false, embeddedContext: true },
  sessionCapabilities: { resume: {}, close: {}, load: {}, list: {}, additionalDirectories: {} },
  auth: { logout: {} },
};
// agy lists its models twice: the option of category `model` by base name, the older `models`
// object by base name and level.
const AGY_SESSION = {
  models: {
    currentModelId: "gemini-4-neon-high",
    availableModels: [{ modelId: "gemini-4-neon-high" }, { modelId: "gemini-4-neon-low" }],
  },
  modes: {
    currentModeId: "default",
    availableModes: [{ id: "default" }, { id: "accept-edits" }, { id: "auto" }, { id: "plan" }],
  },
  configOptions: [
    {
      id: "model",
      category: "model",
      type: "select",
      currentValue: "gemini-4-neon",
      options: [{ value: "gemini-4-neon" }, { value: "gemini-4-carbon" }],
    },
    {
      id: "thought_level",
      category: "thought_level",
      type: "select",
      currentValue: "high",
      options: [{ value: "low" }, { value: "medium" }, { value: "high" }, { value: "xhigh" }],
    },
  ],
};

export type Engine = {
  /** What the stand-in answers a prompt with before the prompt's reply; `undefined` holds it. */
  readonly turn?: (out: (frame: Frame) => void) => Frame | undefined;
  /** A method refused with a message, as internal error (-32603) unless a code is named. */
  readonly fail?: Readonly<
    Record<string, string | { readonly code: number; readonly message: string }>
  >;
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
      const error = typeof refused === "string" ? { code: -32603, message: refused } : refused;
      out({ jsonrpc: "2.0", id: frame["id"], error });
      return;
    }
    switch (method) {
      case "initialize":
        reply({ protocolVersion: 1, agentCapabilities: AGY_CAPABILITIES });
        return;
      case "session/new":
      case "session/resume":
        reply({ sessionId: SESSION, ...AGY_SESSION });
        return;
      case "session/prompt": {
        const result = play?.(out);
        if (result !== undefined) reply(result);
        return;
      }
      default:
        reply({});
        return;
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

type Line = Readonly<Record<string, unknown>>;

/** Today's log lines (no `v`) the core's one writer makes of a turn's events. */
export const legacyLines = (events: readonly HarnessEvent[]): Line[] => {
  const lines: Line[] = [];
  const narrator = narrate(
    { append: (_turn, body) => void lines.push(body), end: () => false },
    TurnId("t0001"),
  );
  for (const event of events) narrator.emit(event);
  narrator.flush();
  return lines.filter((line) => line["v"] === undefined);
};
