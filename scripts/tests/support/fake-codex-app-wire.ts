import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  watch,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import {
  BAD_JSON_ANSWER,
  KIT_ENV,
  KIT_USAGE,
  LAST_BLOCK,
  modesOf,
  recordFact,
  startOf,
  TWO_JSON_ANSWER,
} from "../../src/conformance/protocol.ts";
import { asText, isRecord } from "../../src/core/disk/files.ts";

// What fake-codex-app-server.ts serves from: the recorded 0.172.0 wire's thread and message
// shapes, the thread files under $CODEX_HOME, and the kit's answer for each mode.

export type Frame = Readonly<Record<string, unknown>>;
export type Turn = { readonly id: string; status: string; readonly items: Frame[] };
export type Thread = { readonly id: string; readonly turns: Turn[] };

export const env = process.env;
export const modes = modesOf(env);
export const approving = (env[KIT_ENV.mode] ?? "").split(",").includes("approve");
export const home = env["CODEX_HOME"] ?? join(env["HOME"] ?? ".", ".codex");
const store = join(home, "fake-threads");

export const field = (frame: Frame | undefined, key: string): Frame => {
  const value = frame?.[key];
  return isRecord(value) ? value : {};
};
const recorded = readFileSync(
  join(import.meta.dir, "..", "fixtures", "wire", "codex-app-session.ndjson"),
  "utf8",
)
  .split("\n")
  .filter((line) => line !== "")
  .map((line): unknown => JSON.parse(line))
  .filter(isRecord);
export const THREAD = field(
  field(
    recorded.find((frame) => frame["method"] === "thread/started"),
    "params",
  ),
  "thread",
);
// The reply to the recorded `model/list` request, so the fake lists what the real server listed.
const listedAt = recorded.findIndex((frame) => field(frame, "__sent")["method"] === "model/list");
const listId = field(recorded[listedAt], "__sent")["id"];
export const MODELS = field(
  recorded.find((frame) => frame["id"] === listId && frame["method"] === undefined),
  "result",
)["data"];
export const MESSAGE = recorded
  .map((frame) => field(field(frame, "params"), "item"))
  .find((item) => item["type"] === "agentMessage");

// Facts the conformance kit reads beyond the protocol's own kinds.
export const recordExtra = (fact: Frame): void => {
  const file = env[KIT_ENV.record];
  if (file !== undefined)
    appendFileSync(file, `${JSON.stringify({ pid: process.pid, ...fact })}\n`);
};

const isTurn = (value: unknown): value is Turn =>
  isRecord(value) && typeof value["id"] === "string" && Array.isArray(value["items"]);
export const load = (id: string): Thread => {
  const file = join(store, `${id}.json`);
  const parsed: unknown = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
  const turns =
    isRecord(parsed) && Array.isArray(parsed["turns"]) ? parsed["turns"].filter(isTurn) : [];
  return { id, turns };
};
export const save = (thread: Thread): void => {
  mkdirSync(store, { recursive: true });
  writeFileSync(join(store, `${thread.id}.json`), JSON.stringify(thread));
};

export const usage = {
  inputTokens: KIT_USAGE.input_tokens,
  cachedInputTokens: KIT_USAGE.cache_read_tokens,
  cacheWriteInputTokens: 0,
  outputTokens: KIT_USAGE.output_tokens,
  reasoningOutputTokens: KIT_USAGE.thinking_tokens,
  totalTokens: KIT_USAGE.total_tokens,
};

// One request of each kind the approval table knows, and how to read its answer back.
type Approval = {
  readonly kind: "command" | "file_change" | "permission" | "question" | "other";
  readonly method: string;
  readonly body: Frame;
  readonly allowed: (reply: Frame) => boolean;
};
const result = (reply: Frame): Frame => field(reply, "result");
export const APPROVALS: readonly Approval[] = [
  {
    kind: "command",
    method: "item/commandExecution/requestApproval",
    body: { kind: "command", command: "touch kit.txt" },
    allowed: (reply) => result(reply)["decision"] === "accept",
  },
  {
    kind: "file_change",
    method: "item/fileChange/requestApproval",
    body: {},
    allowed: (reply) => result(reply)["decision"] === "accept",
  },
  {
    kind: "permission",
    method: "item/permissions/requestApproval",
    body: { permissions: { network: { enabled: true }, fileSystem: null } },
    allowed: (reply) => Object.keys(field(result(reply), "permissions")).length > 0,
  },
  {
    kind: "question",
    method: "item/tool/requestUserInput",
    body: { questions: [{ id: "q", question: "which?" }], isBlocking: true },
    allowed: (reply) => Object.keys(field(result(reply), "answers")).length > 0,
  },
  {
    kind: "other",
    method: "item/tool/call",
    body: { tool: "kit_tool", arguments: {} },
    // A DynamicToolCallResponse needs its content items and a success flag; anything else is
    // not an answer codex accepts.
    allowed: (reply) => {
      const answered = result(reply);
      return Array.isArray(answered["contentItems"]) && answered["success"] === true;
    },
  },
];

/** The approval fact for a request and its answer; an error to an `other` request has no allow form. */
export const approvalFact = (approval: Approval, reply: Frame) =>
  approval.kind === "other" && reply["error"] !== undefined
    ? ({ kind: "approval", request: "other", decision: "decline", no_allow_form: true } as const)
    : ({
        kind: "approval",
        request: approval.kind,
        decision: approval.allowed(reply) ? "allow" : "decline",
      } as const);

export const textOf = (body: Frame): string =>
  (Array.isArray(body["input"]) ? body["input"].filter(isRecord) : [])
    .map((part) => asText(part["text"]) ?? "")
    .join("");

export const answerText = (message: string, schema: boolean): string => {
  if (modes.has("two_json")) return schema ? JSON.stringify(LAST_BLOCK) : TWO_JSON_ANSWER;
  if (modes.has("bad_json")) return BAD_JSON_ANSWER;
  return schema ? JSON.stringify({ echo: message }) : `echo: ${message}`;
};

export const startedAt = (): { started_at?: string } => {
  const started_at = startOf(process.pid);
  return started_at === undefined ? {} : { started_at };
};

/**
 * The launch fact of one conversation: the thread it resumed as its session, and the surface it
 * served (`app-server-own` on stdio, `app-server` on the socket), one per runner lifetime.
 */
export const recordConversation = (
  argv: readonly string[],
  resumed: string | undefined,
  surface: string,
): void => {
  const started_at = startOf(process.pid);
  recordFact(env, {
    kind: "launch",
    argv,
    env_keys: Object.keys(env).sort(),
    session_env: resumed === undefined ? [] : [resumed],
    surface,
    ...(started_at === undefined ? {} : { started_at }),
  });
};

export const INITIALIZED_RESULT = {
  userAgent: "fake_codex/0.172.0",
  codexHome: home,
  platformFamily: "unix",
  platformOs: "linux",
};

/**
 * Resolves once `path` exists, or rejects when `ends` (a server that should create it, a turn
 * that should hold) settles first, either way; the test runner's own budget is the only bound.
 */
export const appears = (path: string, ends?: Promise<unknown>): Promise<void> => {
  if (existsSync(path)) return Promise.resolve();
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  mkdirSync(dirname(path), { recursive: true });
  const watcher = watch(dirname(path), () => {
    if (existsSync(path)) done();
  });
  function done(): void {
    watcher.close();
    resolve();
  }
  const gone = (): void => {
    watcher.close();
    reject(new Error(`what should have created ${path} ended first`));
  };
  void ends?.then(gone, gone);
  if (existsSync(path)) done();
  return promise;
};

type Served = (line: string) => Promise<void>;

/**
 * Serves one conversation per WebSocket on the Unix socket `listen`. The socket is bound under a
 * temporary name and moved into place once listening, so a client that sees the path can always
 * connect; each connection is counted before its upgrade, so one that never upgrades counts too.
 */
export const serveSocket = (
  listen: string,
  conversationFor: (send: (frame: Frame) => void, drop: () => void) => Served,
): void => {
  type Data = { handle?: Served };
  mkdirSync(dirname(listen), { recursive: true });
  const binding = `${listen}.${process.pid}.tmp`;
  Bun.serve<Data>({
    unix: binding,
    fetch: (request, server) => {
      recordExtra({ kind: "connect" });
      return server.upgrade(request, { data: {} })
        ? undefined
        : new Response("upgrade", { status: 426 });
    },
    websocket: {
      open: (ws) => {
        ws.data.handle = conversationFor(
          (frame) => ws.send(JSON.stringify(frame)),
          () => ws.close(1011, "dropped"),
        );
      },
      message: async (ws, message) => {
        await ws.data.handle?.(
          typeof message === "string" ? message : new TextDecoder().decode(message),
        );
      },
    },
  });
  renameSync(binding, listen);
};
