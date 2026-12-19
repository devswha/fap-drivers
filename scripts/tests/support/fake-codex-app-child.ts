import type { ThreadContext, TurnInput, TurnIo } from "../../src/driver-kit/contract.ts";
import { kit } from "../../src/driver-kit/kit.ts";
import type { Frame } from "../../src/driver-kit/specs.ts";
import { appSpec, type Wire } from "../../src/drivers/codex-app/spec.ts";
import { naming } from "../../src/drivers/codex-app/title.ts";
import type { scriptedChild } from "./scripted-rpc.ts";

// The shipped app-server spec on the shipped rpc driver, against an in-process child that answers
// exactly what each case needs, in the order it needs.

export const THREAD = "thread-1";
export const TURN = "turn-1";
export const input: TurnInput = { turn_id: "t0001", message: "go", model: "m" };

export const context = (session?: string): ThreadContext => ({
  thread: "t",
  binary: "codex",
  cwd: "/work",
  model: "m",
  preset: "full-access",
  add_dirs: [],
  extra_args: [],
  env: {},
  hide: [],
  ...(session === undefined ? {} : { session: { id: session } }),
});

export const open = (wire: Wire, session?: string) =>
  kit
    .rpcDriver(
      appSpec(
        wire,
        context(session),
        { id: "codex", label: "codex", locate: () => "codex" },
        naming(undefined),
      ),
    )
    .open(context(session));

export const reply = (frame: Frame, result: Frame): Frame => ({ id: frame["id"], result });
export const note = (method: string, params: Frame): Frame => ({
  method,
  params: { threadId: THREAD, ...params },
});
export const answered = (text: string): Frame =>
  note("item/completed", {
    turnId: TURN,
    item: { type: "agentMessage", id: "m1", text, phase: "final_answer" },
  });
export const completed = (status: string): Frame =>
  note("turn/completed", { turn: { id: TURN, status, items: [], error: null } });

// The opening every case shares: initialize and the thread it starts or resumes.
export const opening = (frame: Frame, out: (frame: Frame) => void): boolean => {
  const method = frame["method"];
  if (method === "initialize") out(reply(frame, { userAgent: "fake" }));
  else if (method === "thread/start" || method === "thread/resume")
    out(reply(frame, { thread: { id: THREAD } }));
  else return method === "initialized";
  return true;
};

export const ioWith = (
  child: ReturnType<typeof scriptedChild>,
  extra: Partial<TurnIo> = {},
): TurnIo => ({
  emit: () => undefined,
  recorded: async () => ({ lines: [], stderr: "", steps: [] }),
  record: async () => undefined,
  session: () => undefined,
  spawn: () => child.handle,
  interrupted: new AbortController().signal,
  interruptAnswered: () => Promise.resolve(),
  interruptTaken: () => undefined,
  steers: (async function* () {})(),
  controls: (async function* () {})(),
  ...extra,
});

export const methodsSent = (child: ReturnType<typeof scriptedChild>): unknown[] =>
  child.sent.map((frame) => frame["method"]);
