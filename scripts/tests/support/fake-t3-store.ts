import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  BAD_JSON_ANSWER,
  FAIL_TEXT,
  holdTurn,
  LAST_BLOCK,
  modesOf,
  TWO_JSON_ANSWER,
} from "../../src/conformance/protocol.ts";
import { isRecord, type Json } from "../../src/core/disk/files.ts";

// The threads and runs of the stand-in T3 Code server (fake-t3-server.ts), answering in the shapes
// recorded from T3 Code 0.1.13 (tests/fixtures/wire/t3code-*.ndjson), and following the kit's
// modes: `fail`, `hold`, `two_json`, `bad_json` and `ignore_steer`.

export const env = process.env;
export const modes = modesOf(env);

const recorded = (name: string): Json[] =>
  readFileSync(join(import.meta.dir, "..", "fixtures", "wire", `t3code-${name}.ndjson`), "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line): unknown => JSON.parse(line))
    .filter(isRecord);

const capabilitiesResult = recorded("capabilities")[0]?.["result"];
export const CAPABILITIES: Json = isRecord(capabilitiesResult) ? capabilitiesResult : {};

export type Item = {
  readonly position: number;
  readonly itemId: string;
  readonly runId: string;
  readonly type: string;
  status: string;
  readonly title: string | null;
  readonly text: string;
};

export type Run = {
  readonly runId: string;
  status: string;
  readonly message: string;
  readonly schema: boolean;
  readonly steers: string[];
  output?: unknown;
  readonly stop: () => void;
};

export type Selection = { instanceId: string; model: string; options?: readonly Json[] };

export type Thread = {
  readonly threadId: string;
  title: string;
  readonly projectId: string;
  selection: Selection;
  readonly runtimeMode: string;
  readonly runs: Run[];
  readonly items: Item[];
  archived: boolean;
  /** Woken on every change, for the waits that watch this thread. */
  readonly changed: Set<() => void>;
};

export const threads = new Map<string, Thread>();
const ENDED = new Set(["completed", "interrupted", "failed", "cancelled"]);
export const ended = (run: Run): boolean => ENDED.has(run.status);

export const touch = (thread: Thread): void => {
  for (const wake of [...thread.changed]) wake();
};

const addItem = (
  thread: Thread,
  runId: string,
  type: string,
  status: string,
  text: string,
): Item => {
  const item: Item = {
    position: thread.items.length,
    itemId: `turn-item:${crypto.randomUUID()}`,
    runId,
    type,
    status,
    title: null,
    text,
  };
  thread.items.push(item);
  touch(thread);
  return item;
};

const answerOf = (run: Run): string => {
  if (modes.has("two_json")) return run.schema ? JSON.stringify(LAST_BLOCK) : TWO_JSON_ANSWER;
  if (modes.has("bad_json")) return BAD_JSON_ANSWER;
  const steered = run.steers.map((steer) => ` steer: ${steer}`).join("");
  return run.schema ? JSON.stringify({ echo: run.message }) : `echo: ${run.message}${steered}`;
};

/** Starts a run of `message` on `thread`; it settles in the background as the kit's modes say. */
export const startRun = (thread: Thread, message: string, schema: boolean): Run => {
  const stop = Promise.withResolvers<void>();
  const runId = `run:thread:${thread.threadId}:ordinal:${thread.runs.length + 1}`;
  const run: Run = { runId, status: "running", message, schema, steers: [], stop: stop.resolve };
  thread.runs.push(run);
  addItem(thread, runId, "user_message", "completed", message);
  void (async () => {
    const failed = modes.has("fail") || (schema && modes.has("bad_json"));
    if (!failed) await holdTurn(env, stop.promise);
    if (run.status === "interrupted") {
      addItem(thread, runId, "run_interrupt_request", "completed", "Stopped by an agent");
    } else if (failed) {
      addItem(thread, runId, "error", "completed", FAIL_TEXT);
      run.status = "failed";
    } else {
      addItem(thread, runId, "assistant_message", "completed", answerOf(run));
      if (run.schema) run.output = modes.has("two_json") ? LAST_BLOCK : { echo: run.message };
      run.status = "completed";
    }
    touch(thread);
  })();
  return run;
};

export const interruptRun = (run: Run): void => {
  if (ended(run)) return;
  run.status = "interrupted";
  run.stop();
};

/** The thread as t3_thread_read shows it, with the fields the recorded answers carry. */
export const viewOf = (thread: Thread): Json => {
  const active = thread.runs.find((run) => !ended(run));
  return {
    threadId: thread.threadId,
    projectId: thread.projectId,
    title: thread.title,
    link: `https://app.t3.codes/threads/ENV/${encodeURIComponent(thread.threadId)}`,
    status: active === undefined ? (thread.runs.at(-1)?.status ?? "idle") : "running",
    latestRunId: thread.runs.at(-1)?.runId ?? null,
    activeRunId: active?.runId ?? null,
    providerInstanceId: thread.selection.instanceId,
    model: thread.selection.model,
    runtimeMode: thread.runtimeMode,
    pendingRequestCount: 0,
    archived: thread.archived,
  };
};

export const itemView = (item: Item): Json => ({
  ...item,
  textTruncated: false,
  nextTextOffset: null,
});

/** Resolves once the run ends, the thread changes, or `ms` passes. */
export const changeOf = (thread: Thread, run: Run, ms: number): Promise<boolean> => {
  if (ended(run)) return Promise.resolve(false);
  const { promise, resolve } = Promise.withResolvers<boolean>();
  const timer = setTimeout(() => done(true), ms);
  const wake = (): void => done(false);
  function done(timedOut: boolean): void {
    clearTimeout(timer);
    thread.changed.delete(wake);
    resolve(timedOut);
  }
  thread.changed.add(wake);
  return promise;
};
