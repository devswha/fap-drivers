import type { Json } from "../../core/disk/files.ts";
import {
  ANY,
  CAPABILITIES,
  checked,
  CONFIGURED,
  FORKED,
  INTERRUPTED,
  PENDING,
  PROJECT,
  PROJECTS,
  QUESTIONS,
  READ,
  STARTED,
  WAITED,
  type Capabilities,
  type Configured,
  type Project,
  type Question,
  type Read,
  type Selection,
  type Started,
  type Waited,
} from "./answers.ts";
import { CALL_MS, type Session } from "./mcp.ts";

// One typed function per T3 Code tool this driver calls, each answer checked at the boundary.
// Writes carry the caller's clientRequestId, so a retry after a lost answer is the same write.

export type RuntimeMode = "full-access" | "auto" | "auto-accept-edits" | "approval-required";

const call = async (session: Session, tool: string, args: Json, ms = CALL_MS): Promise<unknown> =>
  session.call(tool, args, ms);

export const capabilities = async (session: Session, search?: string): Promise<Capabilities> =>
  checked(
    "orchestrator_capabilities",
    CAPABILITIES,
    await call(session, "orchestrator_capabilities", search === undefined ? {} : { search }),
  );

/** Every project, page by page; a server that repeats a cursor is not followed round. */
export const projects = async (session: Session): Promise<Project[]> => {
  const all: Project[] = [];
  const seen = new Set<number>();
  let cursor: number | null = 0;
  while (cursor !== null && !seen.has(cursor)) {
    seen.add(cursor);
    const page: { readonly projects: readonly Project[]; readonly nextCursor: number | null } =
      checked(
        "t3_project_list",
        PROJECTS,
        await call(session, "t3_project_list", { cursor, limit: 100 }),
      );
    all.push(...page.projects);
    cursor = page.nextCursor;
  }
  return all;
};

export const createProject = async (
  session: Session,
  title: string,
  workspaceRoot: string,
): Promise<Project> =>
  checked(
    "t3_project_create",
    PROJECT,
    await call(session, "t3_project_create", { title, workspaceRoot }),
  );

export type Launch = {
  readonly title: string;
  readonly place: { readonly projectId: string } | { readonly scratch: true };
  readonly modelSelection?: Selection;
  readonly runtimeMode: RuntimeMode;
  readonly message: string;
  readonly outputSchema?: unknown;
  readonly clientRequestId: string;
};

export const launch = async (session: Session, input: Launch): Promise<Started> => {
  const { place, outputSchema, ...rest } = input;
  const args = { ...rest, ...place, ...(outputSchema === undefined ? {} : { outputSchema }) };
  return checked("t3_thread_launch", STARTED, await call(session, "t3_thread_launch", args));
};

export type SendMode = "auto" | "queue" | "steer";

export const send = async (
  session: Session,
  input: {
    readonly threadId: string;
    readonly message: string;
    readonly mode: SendMode;
    readonly clientRequestId: string;
    readonly outputSchema?: unknown;
  },
): Promise<Started> => {
  const { outputSchema, ...rest } = input;
  const args = { ...rest, ...(outputSchema === undefined ? {} : { outputSchema }) };
  return checked("t3_thread_send", STARTED, await call(session, "t3_thread_send", args));
};

/** Waits on one run, always by its id: without one T3 answers for whichever run is newest. */
export const wait = async (
  session: Session,
  input: {
    readonly threadId: string;
    readonly runId: string;
    readonly timeoutMs: number;
    readonly untilOutput?: true;
  },
): Promise<Waited> =>
  checked(
    "t3_thread_wait",
    WAITED,
    await call(session, "t3_thread_wait", input, input.timeoutMs + CALL_MS),
  );

/** The thread's items in order, from just after `after`; `textOffset` continues one cut item. */
export const read = async (
  session: Session,
  input: {
    readonly threadId: string;
    readonly after?: number;
    readonly itemId?: string;
    readonly textOffset?: number;
  },
): Promise<Read> =>
  checked(
    "t3_thread_read",
    READ,
    await call(session, "t3_thread_read", {
      threadId: input.threadId,
      view: "activity",
      limit: 100,
      maxCharsPerItem: 20_000,
      ...(input.itemId === undefined
        ? { afterPosition: input.after ?? -1 }
        : { itemId: input.itemId, textOffset: input.textOffset ?? 0 }),
    }),
  );

/** The thread's title and newest item position (-1 when empty): a read with no position is newest first. */
export const latest = async (
  session: Session,
  threadId: string,
): Promise<{ readonly position: number; readonly title: string }> => {
  const view = checked(
    "t3_thread_read",
    READ,
    await call(session, "t3_thread_read", { threadId, view: "activity", limit: 1 }),
  );
  return { position: view.items[0]?.position ?? -1, title: view.thread.title };
};

export const interrupt = async (
  session: Session,
  input: { readonly threadId: string; readonly runId: string; readonly clientRequestId: string },
): Promise<{ readonly runId: string | null; readonly status: string }> =>
  checked("t3_thread_interrupt", INTERRUPTED, await call(session, "t3_thread_interrupt", input));

export const configured = async (session: Session, threadId: string): Promise<Configured> =>
  checked(
    "t3_thread_configure",
    CONFIGURED,
    await call(session, "t3_thread_configure", { threadId }),
  );

export const configure = async (
  session: Session,
  threadId: string,
  modelSelection: Selection,
): Promise<void> => {
  checked(
    "t3_thread_configure",
    ANY,
    await call(session, "t3_thread_configure", { threadId, modelSelection }),
  );
};

export const rename = async (
  session: Session,
  threadId: string,
  title: string,
  clientRequestId: string,
): Promise<void> => {
  checked(
    "t3_thread_update",
    ANY,
    await call(session, "t3_thread_update", { threadId, action: "rename", title, clientRequestId }),
  );
};

export const fork = async (session: Session, threadId: string, title: string): Promise<string> =>
  checked(
    "t3_thread_transfer",
    FORKED,
    await call(session, "t3_thread_transfer", { action: "fork", threadId, title }),
  ).targetThreadId;

export const archive = async (session: Session, threadId: string): Promise<void> => {
  checked(
    "t3_thread_organize",
    ANY,
    await call(session, "t3_thread_organize", { threadId, action: "archive" }),
  );
};

/** The ids of the questions still waiting in a thread; approvals are never listed. */
export const pendingQuestions = async (session: Session, threadId: string): Promise<string[]> => [
  ...checked(
    "t3_pending_request",
    PENDING,
    await call(session, "t3_pending_request", { action: "list", threadId }),
  ).requestIds,
];

export const question = async (
  session: Session,
  threadId: string,
  requestId: string,
): Promise<readonly Question[]> =>
  checked(
    "t3_pending_request",
    QUESTIONS,
    await call(session, "t3_pending_request", { action: "read", threadId, requestId }),
  ).questions;

export const answer = async (
  session: Session,
  input: { readonly threadId: string; readonly requestId: string; readonly answers: Json },
): Promise<void> => {
  checked(
    "t3_pending_request",
    ANY,
    await call(session, "t3_pending_request", { action: "respond", ...input }),
  );
};
