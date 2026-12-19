import { spawn } from "node:child_process";
import { copyFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { isRecord, type Json } from "../../../src/core/disk/files.ts";
import type {
  SdkOptions,
  SdkQuery,
  SdkSpawned,
  SdkUserMessage,
  SdkWarm,
} from "../../../src/drivers/claude-sdk/load.ts";
import { markFork, PROBE_ENV, sessionFile } from "./sessions.ts";

// A stand-in for @anthropic-ai/claude-agent-sdk with the same query, forkSession and startup.
// It speaks to its `claude` the wire the real package speaks to Claude Code, as recorded in
// tests/fixtures/wire/claude-sdk-*.ndjson: stream-json lines both ways and control requests
// answered by control responses. It starts `pathToClaudeCodeExecutable` (else ./claude) through
// `spawnClaudeCodeProcess` when one is given, as the real package does.

const argsOf = (options: SdkOptions): string[] => [
  "--output-format",
  "stream-json",
  "--verbose",
  "--input-format",
  "stream-json",
  `--model=${options.model ?? "default"}`,
  `--permission-mode=${options.permissionMode ?? "default"}`,
  ...(options.resume === undefined ? [] : ["--resume", options.resume]),
  ...(options.effort === undefined ? [] : [`--effort=${options.effort}`]),
  ...(options.outputFormat === undefined
    ? []
    : ["--json-schema", JSON.stringify(options.outputFormat.schema)]),
];

// `probe` marks a process startup() began, which the fake reports as a probe, not a launch.
const launch = (options: SdkOptions, abort: AbortSignal, probe: boolean): SdkSpawned => {
  const command = options.pathToClaudeCodeExecutable ?? join(import.meta.dir, "claude");
  const env = { ...(options.env ?? process.env), ...(probe ? { [PROBE_ENV]: "1" } : {}) };
  const spawnOptions = { command, args: argsOf(options), env, signal: abort };
  if (options.spawnClaudeCodeProcess !== undefined) {
    return options.spawnClaudeCodeProcess({
      ...spawnOptions,
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    });
  }
  return spawn(command, argsOf(options), {
    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    env: { ...env },
    stdio: ["pipe", "pipe", "inherit"],
  });
};

const connect = (
  options: SdkOptions,
  prompt: AsyncIterable<SdkUserMessage>,
  probe = false,
): SdkQuery => {
  const abort = new AbortController();
  const child = launch(options, abort.signal, probe);
  const replies = new Map<string, PromiseWithResolvers<Json>>();
  const frames: Json[] = [];
  let ended = false;
  let failure: unknown;
  let initDone = false;
  let wake: (() => void) | undefined;
  const write = (frame: Json): void => {
    if (!child.stdin.writableEnded) child.stdin.write(`${JSON.stringify(frame)}\n`);
  };
  const request = (body: Json): Promise<Json> => {
    const request_id = crypto.randomUUID();
    const reply = Promise.withResolvers<Json>();
    replies.set(request_id, reply);
    // A request Claude Code can no longer read is refused to its caller alone: left registered,
    // its reply would be rejected again at the exit, with no one awaiting it.
    try {
      write({ type: "control_request", request_id, request: body });
    } catch (error) {
      replies.delete(request_id);
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
    return reply.promise;
  };
  const answerTool = async (id: string, body: Json): Promise<void> => {
    const input = isRecord(body["input"]) ? { ...body["input"] } : {};
    const ask = options.canUseTool;
    const answer =
      ask === undefined
        ? { behavior: "deny", message: "no canUseTool" }
        : await ask(String(body["tool_name"]), input, { signal: abort.signal });
    write({
      type: "control_response",
      response: { subtype: "success", request_id: id, response: answer },
    });
  };
  const lines = createInterface({ input: child.stdout });
  lines.on("line", (line) => {
    const frame: unknown = JSON.parse(line);
    if (!isRecord(frame)) return;
    const response = frame["response"];
    if (frame["type"] === "control_response" && isRecord(response)) {
      replies
        .get(String(response["request_id"]))
        ?.resolve(isRecord(response["response"]) ? response["response"] : {});
      return;
    }
    const body = frame["request"];
    if (frame["type"] === "control_request" && isRecord(body)) {
      void answerTool(String(frame["request_id"]), body);
      return;
    }
    frames.push(frame);
    wake?.();
  });
  // As the real SDK does, a request still unanswered when Claude Code exits is rejected.
  lines.on("close", () => {
    const exited = new Error("Claude Code exited");
    for (const reply of replies.values()) reply.reject(exited);
    if (!initDone) failure ??= exited;
    replies.clear();
    ended = true;
    wake?.();
  });
  const initialized = request({ subtype: "initialize" });
  void initialized.then(
    () => (initDone = true),
    () => undefined,
  );
  // Claude Code may exit before it answers initialize: the query then ends with that failure.
  void (async () => {
    await initialized;
    for await (const message of prompt) write(message);
  })().catch((error: unknown) => {
    failure = error;
    ended = true;
    wake?.();
  });
  async function* messages(): AsyncGenerator {
    for (;;) {
      const next = frames.shift();
      if (next !== undefined) yield next;
      else if (failure !== undefined) throw failure;
      else if (ended) return;
      else await new Promise<void>((resolve) => (wake = resolve));
    }
  }
  const fromInit = async (key: string): Promise<unknown> => (await initialized)[key];
  return Object.assign(messages(), {
    interrupt: () => request({ subtype: "interrupt" }),
    setModel: async (model?: string) => {
      await request({ subtype: "set_model", model });
    },
    applyFlagSettings: async (settings: Json) => {
      await request({ subtype: "apply_flag_settings", settings });
    },
    supportedModels: async () => {
      const models = await fromInit("models");
      return Array.isArray(models) ? models.filter(isRecord).map(modelOf) : [];
    },
    accountInfo: async () => {
      const account = await fromInit("account");
      return isRecord(account) ? { ...account } : {};
    },
    cancelAsyncMessage: async (uuid: string) => {
      if (options.env?.["FAKE_CLAUDE_SDK_CANCEL"] === "reject") {
        throw new Error("control request rejected");
      }
      const reply = await request({ subtype: "cancel_async_message", message_uuid: uuid });
      return reply["cancelled"] === true;
    },
    close: () => {
      child.stdin.end();
    },
  });
};

const modelOf = (model: Json) => ({
  value: String(model["value"]),
  displayName: String(model["displayName"]),
  supportedEffortLevels: Array.isArray(model["supportedEffortLevels"])
    ? model["supportedEffortLevels"].map(String)
    : [],
});

export const query = (params: {
  readonly prompt: AsyncIterable<SdkUserMessage>;
  readonly options?: SdkOptions;
}): SdkQuery => connect(params.options ?? {}, params.prompt);

export const forkSession = (
  sessionId: string,
  options?: { readonly dir?: string },
): Promise<{ readonly sessionId: string }> => {
  const dir = options?.dir ?? process.cwd();
  const source = sessionFile(dir, sessionId);
  const fork = crypto.randomUUID();
  if (!existsSync(source)) return Promise.reject(new Error(`no session ${sessionId} in ${dir}`));
  copyFileSync(source, sessionFile(dir, fork));
  markFork(dir, sessionId, fork);
  return Promise.resolve({ sessionId: fork });
};

async function* silent(): AsyncGenerator<SdkUserMessage> {}

export const startup = (params?: { readonly options?: SdkOptions }): Promise<SdkWarm> => {
  let used = false;
  const warm = connect(params?.options ?? {}, silent(), true);
  return Promise.resolve({
    query: () => {
      if (used) throw new Error("a warm query is used once");
      used = true;
      return warm;
    },
    close: () => warm.close(),
  });
};
