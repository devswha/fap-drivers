import type { Level, Preset } from "../../driver-kit/capabilities.ts";
import { approvalNotice, decide, type ApprovalKind } from "../../driver-kit/approvals.ts";
import type { SessionRef, ThreadContext, TurnInput } from "../../driver-kit/contract.ts";
import { StartRefused, type Answered, type Ask, type Frame } from "../../driver-kit/specs.ts";
import { codexInput } from "./input.ts";
import { asText, isRecord } from "../../core/disk/files.ts";
import { assertNever } from "../../core/primitives/result.ts";

// The requests a runner sends the app server and the answers it gives the server's own requests.
// Only fields both the recorded 0.172 schema and older 0.14x servers accept are sent.

const CLIENT = { name: "fap-drivers", title: "fap-drivers", version: "1" } as const;

export const initialize = (id: string): Frame => ({
  id,
  method: "initialize",
  params: { clientInfo: CLIENT, capabilities: null },
});

export const INITIALIZED: Frame = { method: "initialized" };

export const isReplyTo = (frame: Frame, id: string): boolean =>
  frame["id"] === id && frame["method"] === undefined;

/** The server's error text of a reply, or undefined for a result. */
export const replyError = (frame: Frame): string | undefined => {
  const error = frame["error"];
  if (!isRecord(error)) return undefined;
  return asText(error["message"]) ?? JSON.stringify(error);
};

export const resultOf = (frame: Frame): Frame => {
  const result = frame["result"];
  return isRecord(result) ? result : {};
};

/** Sends one request and answers its result, or throws the server's error text. */
export const request = async (ask: Ask, method: string, params: unknown): Promise<Frame> => {
  const reply = await ask((id) => ({
    send: { id, method, params },
    match: (frame) => isReplyTo(frame, id),
  }));
  const error = replyError(reply);
  if (error !== undefined) throw new Error(`codex refused ${method}: ${error}`);
  return resultOf(reply);
};

const policy = (preset: Preset): Frame => {
  switch (preset) {
    case "full-access":
      return { approvalPolicy: "never", sandbox: "danger-full-access" };
    case "auto":
      return {
        approvalPolicy: "on-request",
        sandbox: "workspace-write",
        approvalsReviewer: "auto_review",
      };
    case "accept-edits":
      return { approvalPolicy: "on-request", sandbox: "workspace-write" };
    case "read-only":
      return { approvalPolicy: "on-request", sandbox: "read-only" };
    default:
      return assertNever(preset);
  }
};

const writableRoots = (thread: ThreadContext): Frame =>
  thread.add_dirs.length === 0
    ? {}
    : { config: { "sandbox_workspace_write.writable_roots": thread.add_dirs } };

/** `thread/start` for a thread with no session, else `thread/resume` of its session. */
export const openThread = (
  thread: ThreadContext,
  ref: SessionRef | undefined,
  provider?: string,
): { readonly method: string; readonly params: Frame } => {
  const common = {
    ...(provider === undefined ? {} : { modelProvider: provider }),
    cwd: thread.cwd,
    ...(thread.model === "" ? {} : { model: thread.model }),
    ...policy(thread.preset),
    ...writableRoots(thread),
  };
  if (ref !== undefined) {
    return { method: "thread/resume", params: { threadId: ref.id, ...common } };
  }
  const context = thread.context === undefined ? {} : { developerInstructions: thread.context };
  return { method: "thread/start", params: { ...common, ...context } };
};

export const forkThread = (
  thread: ThreadContext,
  source: SessionRef,
  provider?: string,
): Frame => ({
  ...(provider === undefined ? {} : { modelProvider: provider }),
  threadId: source.id,
  cwd: thread.cwd,
  ...policy(thread.preset),
});

export const effortOf = (level: Level): string => (level === "off" ? "none" : level);

/** `turn/start` with the turn's blocks; a turn whose blocks codex cannot take is refused unsent. */
export const turnStart = (
  id: string,
  thread_id: string,
  turn: TurnInput,
  schema: unknown,
): Frame => {
  const sent = codexInput(turn);
  if ("problem" in sent) throw new StartRefused("content_unsupported", sent.problem);
  return {
    id,
    method: "turn/start",
    params: {
      threadId: thread_id,
      input: sent.input,
      ...(turn.model === "" ? {} : { model: turn.model }),
      ...(turn.reasoning === undefined ? {} : { effort: effortOf(turn.reasoning) }),
      ...(schema === undefined ? {} : { outputSchema: schema }),
    },
  };
};

export const turnSteer = (
  id: string,
  thread_id: string,
  turn_id: string,
  input: readonly Frame[],
): Frame => ({
  id,
  method: "turn/steer",
  params: { threadId: thread_id, expectedTurnId: turn_id, input },
});

export const turnInterrupt = (id: string, thread_id: string, turn_id: string): Frame => ({
  id,
  method: "turn/interrupt",
  params: { threadId: thread_id, turnId: turn_id },
});

const KINDS: Readonly<Record<string, ApprovalKind>> = {
  "item/commandExecution/requestApproval": "command",
  execCommandApproval: "command",
  "item/fileChange/requestApproval": "file_change",
  applyPatchApproval: "file_change",
  "item/permissions/requestApproval": "permission",
  "item/tool/requestUserInput": "question",
  "mcpServer/elicitation/request": "question",
};

const allowed = (method: string, params: Frame, allow: boolean): Frame => {
  switch (method) {
    case "execCommandApproval":
    case "applyPatchApproval":
      return { decision: allow ? "approved" : "denied" };
    case "item/permissions/requestApproval": {
      const asked = isRecord(params["permissions"]) ? params["permissions"] : {};
      const granted = Object.fromEntries(
        Object.entries(asked).filter(([, value]) => value !== null),
      );
      return { permissions: allow ? granted : {}, scope: "turn" };
    }
    case "item/tool/requestUserInput":
      return { answers: {} };
    case "mcpServer/elicitation/request":
      return { action: "decline", content: null, _meta: null };
    default:
      return { decision: allow ? "accept" : "decline" };
  }
};

/**
 * The reply to a request the server blocks a turn on, decided by the thread's preset. A request
 * of any other kind (a client tool call, a token refresh) has no answer a runner could give
 * truthfully, so it is declined with an error whatever the preset, and nothing waits for a human.
 */
export const answerFor =
  (preset: Preset) =>
  (frame: Frame): Answered | undefined => {
    const method = asText(frame["method"]);
    const id = frame["id"];
    if (method === undefined || id === undefined) return undefined;
    const kind = Object.hasOwn(KINDS, method) ? KINDS[method] : undefined;
    if (kind === undefined) {
      return {
        reply: { id, error: { code: -32601, message: `fap-drivers answers no ${method} request` } },
        notice: approvalNotice(preset, "other", "decline", true),
      };
    }
    const decision = decide(preset, kind);
    const notice = approvalNotice(preset, kind, decision);
    const params = isRecord(frame["params"]) ? frame["params"] : {};
    return { reply: { id, result: allowed(method, params, decision === "allow") }, notice };
  };

// What an owned server's command line may carry: config overrides and feature switches. A
// subcommand (`daemon`, `proxy`) or an endpoint (`--listen`) would turn the runner's private,
// credential-bearing child into something else.
const VALUED = ["-c", "--config", "--enable", "--disable"];
const FLAGS = ["--strict-config"];

/** Why `extra_args` cannot go on `codex app-server`, or undefined when they can. */
export const ownArgsProblem = (args: readonly string[]): string | undefined => {
  for (let at = 0; at < args.length; at += 1) {
    const arg = args[at] ?? "";
    if (FLAGS.includes(arg) || VALUED.some((name) => arg.startsWith(`${name}=`))) continue;
    if (VALUED.includes(arg) && args[at + 1] !== undefined) {
      at += 1;
      continue;
    }
    return `\`${arg}\` is not one of ${[...VALUED, ...FLAGS].join(", ")}`;
  }
  return undefined;
};
