import { holdReply, recordFact, startOf } from "../../src/conformance/protocol.ts";
import { asNumber, asText, isRecord, type Json } from "../../src/core/disk/files.ts";
import { capabilitiesFor, readOf } from "./fake-t3-views.ts";
import {
  changeOf,
  ended,
  env,
  interruptRun,
  modes,
  startRun,
  threads,
  touch,
  viewOf,
  type Run,
  type Selection,
  type Thread,
} from "./fake-t3-store.ts";

// The T3 tools the stand-in serves, one MCP session at a time. Per session it records the kit's
// facts: `launch` when the session first starts or sends a turn (with the thread it continues as
// its session), `stdin` and `settings` for each message, `resume` when a session collects a run
// another session started, `query` (held in `hold_reply`) for each call after its own run
// settled, and `fork` for each copy. Every fact carries the server's pid.

export type McpSession = {
  launched: boolean;
  readonly started: Set<string>;
  readonly resumed: Set<string>;
  last?: Run;
};

export class Refused extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

const started_at = startOf(process.pid);
const projects: Json[] = [];

const recordLaunch = (session: McpSession, resumed: string | undefined): void => {
  if (session.launched) return;
  session.launched = true;
  recordFact(env, {
    kind: "launch",
    argv: [],
    env_keys: Object.keys(env).sort(),
    session_env: resumed === undefined ? [] : [resumed],
    surface: "mcp",
    ...(started_at === undefined ? {} : { started_at }),
  });
};

const threadOf = (args: Json): Thread => {
  const thread = threads.get(asText(args["threadId"]) ?? "");
  if (thread === undefined) throw new Refused("thread_not_found", "No such thread.");
  return thread;
};

const runOf = (thread: Thread, runId: unknown): Run => {
  const run = thread.runs.find((each) => each.runId === runId);
  if (run === undefined) throw new Refused("run_not_found", "No such run.");
  return run;
};

// T3 resolves options only as a list of { id, value }; a selection it cannot resolve falls back to
// its default provider, and the write still answers a sequence number (measured on 0.1.13).
const DEFAULT: Selection = { instanceId: "codex", model: "gpt-6.2-sol" };

const selectionOf = (value: unknown): Selection => {
  if (!isRecord(value)) return DEFAULT;
  const selected = value;
  const options = selected["options"];
  if (options !== undefined && !Array.isArray(options)) return DEFAULT;
  return {
    instanceId: asText(selected["instanceId"]) ?? DEFAULT.instanceId,
    model: asText(selected["model"]) ?? "",
    ...(Array.isArray(options) ? { options: options.filter(isRecord) } : {}),
  };
};

const reasoningOf = (selection: Selection): string => {
  const value = selection.options?.[0]?.["value"];
  return typeof value === "string" ? value : "";
};

const turn = (session: McpSession, thread: Thread, message: string, schema: boolean): Run => {
  recordFact(env, { kind: "stdin", text: message });
  const run = startRun(thread, message, schema);
  const { model } = thread.selection;
  recordFact(env, {
    kind: "settings",
    model,
    reasoning: reasoningOf(thread.selection),
    turn: run.runId,
    prompt: message,
  });
  session.started.add(run.runId);
  session.last = run;
  return run;
};

const started = (thread: Thread, run: Run, delivery: string): Json => ({
  threadId: thread.threadId,
  link: viewOf(thread)["link"],
  runId: run.runId,
  status: "starting",
  delivery,
});

const collecting = (session: McpSession, thread: Thread, run: Run): void => {
  if (session.started.has(run.runId) || session.resumed.has(run.runId)) return;
  session.resumed.add(run.runId);
  recordFact(env, { kind: "resume", session: thread.threadId });
};

const tool = async (session: McpSession, name: string, args: Json): Promise<Json> => {
  switch (name) {
    case "orchestrator_capabilities":
      return capabilitiesFor(args);
    case "t3_project_list":
      return { projects, nextCursor: null };
    case "t3_project_create": {
      const project = {
        id: crypto.randomUUID(),
        title: asText(args["title"]) ?? "",
        workspaceRoot: asText(args["workspaceRoot"]) ?? "",
      };
      projects.push(project);
      return project;
    }
    case "t3_thread_launch": {
      const threadId = `mcp:${crypto.randomUUID()}`;
      const thread: Thread = {
        threadId,
        title: asText(args["title"]) ?? "",
        projectId: asText(args["projectId"]) ?? "scratch",
        selection: selectionOf(args["modelSelection"]),
        runtimeMode: asText(args["runtimeMode"]) ?? "full-access",
        runs: [],
        items: [],
        archived: false,
        changed: new Set(),
      };
      threads.set(threadId, thread);
      recordLaunch(session, undefined);
      const run = turn(
        session,
        thread,
        asText(args["message"]) ?? "",
        args["outputSchema"] !== undefined,
      );
      return {
        ...started(thread, run, "started"),
        projectId: thread.projectId,
        modelSelection: thread.selection,
      };
    }
    case "t3_thread_send": {
      const thread = threadOf(args);
      const message = asText(args["message"]) ?? "";
      if (args["mode"] === "steer") {
        recordFact(env, { kind: "stdin", text: message });
        const active = thread.runs.find((run) => !ended(run));
        if (active === undefined || modes.has("ignore_steer"))
          throw new Refused("thread_not_sendable", "No turn to steer.");
        active.steers.push(message);
        return started(thread, active, "steered");
      }
      recordLaunch(session, thread.threadId);
      return started(
        thread,
        turn(session, thread, message, args["outputSchema"] !== undefined),
        "started",
      );
    }
    case "t3_thread_wait": {
      const thread = threadOf(args);
      const run = runOf(thread, args["runId"]);
      collecting(session, thread, run);
      const timedOut = await changeOf(
        thread,
        run,
        Math.min(asNumber(args["timeoutMs"]) ?? 1000, 60_000),
      );
      return {
        threadId: thread.threadId,
        runId: run.runId,
        status: run.status,
        timedOut,
        ...(run.output === undefined ? {} : { output: run.output }),
      };
    }
    case "t3_thread_read":
      return readOf(threadOf(args), args);
    case "t3_thread_interrupt": {
      const thread = threadOf(args);
      const run = runOf(thread, args["runId"]);
      interruptRun(run);
      return { threadId: thread.threadId, runId: run.runId, status: "interrupt_requested" };
    }
    case "t3_thread_configure": {
      const thread = threadOf(args);
      if (args["modelSelection"] !== undefined)
        thread.selection = selectionOf(args["modelSelection"]);
      return {
        threadId: thread.threadId,
        modelSelection: thread.selection,
        runtimeMode: thread.runtimeMode,
        interactionMode: "default",
      };
    }
    case "t3_thread_update": {
      const thread = threadOf(args);
      thread.title = asText(args["title"]) ?? thread.title;
      return { threadId: thread.threadId, action: "rename", title: thread.title };
    }
    case "t3_thread_transfer": {
      const source = threadOf(args);
      const copy: Thread = {
        ...source,
        threadId: `mcp:${crypto.randomUUID()}:fork`,
        runs: [],
        items: source.items.map((item) => ({ ...item })),
        changed: new Set(),
      };
      threads.set(copy.threadId, copy);
      recordFact(env, { kind: "fork", source: source.threadId, copy: copy.threadId });
      return { sequence: 1, targetThreadId: copy.threadId };
    }
    case "t3_thread_organize": {
      const thread = threadOf(args);
      thread.archived = args["action"] === "archive";
      touch(thread);
      return { sequence: 1 };
    }
    case "t3_pending_request":
      return { requestIds: [] };
    default:
      throw new Refused("invalid_request", `Tool '${name}' not found`);
  }
};

// A write T3 already took answers again as it did, as T3 does for a reused clientRequestId.
const written = new Map<string, Json>();

/** Serves one tools/call; a call after the session's own run settled is a query, held in hold_reply. */
export const callTool = async (session: McpSession, name: string, args: Json): Promise<Json> => {
  const after = session.last !== undefined && ended(session.last);
  if (
    after &&
    name !== "t3_thread_launch" &&
    !(name === "t3_thread_send" && args["mode"] !== "steer")
  ) {
    recordFact(env, { kind: "query" });
    await holdReply(env);
  }
  const key = asText(args["clientRequestId"]);
  const known = key === undefined ? undefined : written.get(`${name}:${key}`);
  if (known !== undefined) return known;
  const answer = await tool(session, name, args);
  if (key !== undefined) written.set(`${name}:${key}`, answer);
  return answer;
};
