#!/usr/bin/env bun
import { homedir } from "node:os";
import { asText, isRecord, type Json } from "../../core/disk/files.ts";
import { ThreadId } from "../../core/primitives/ids.ts";
import { readRecord, threadPath } from "../../core/thread-store/store.ts";
import { conforms, s } from "../../../vendor/surface/index.ts";
import { interrupt, send } from "./client.ts";
import { connect, stateDirOf, Unavailable } from "./connect.ts";
import { followRun, type Run } from "./follow.ts";
import { ToolFailed, Unreachable, type Session } from "./mcp.ts";
import { systemSeams } from "./seams.ts";
import { requestId, startTurn, type StartInput } from "./start.ts";

// The runner's child for T3 Code: one MCP session with the running server, spoken to in
// newline-delimited JSON on stdio. The runner asks (`initialize`, `turn/start`, `turn/follow`,
// `turn/steer`, `turn/interrupt`); the bridge answers each by its id and tells what a run does as
// `t3/item`, `t3/question` (a request the runner's peer answers), `t3/approval` and `t3/settled`.
// It writes nothing else to stdout: never its credential, never its environment.
//
//   bun bridge.ts <t3 command>

const [t3] = Bun.argv.slice(2);
if (t3 === undefined) {
  process.stderr.write("usage: bridge.ts <t3 command>\n");
  process.exit(2);
}
const env = process.env;
const home = env["HOME"] ?? homedir();
const stateDir = stateDirOf(env, home);
const write = (frame: Json): void => {
  process.stdout.write(`${JSON.stringify(frame)}\n`);
};

const failure = (error: unknown): Json => {
  if (error instanceof Unavailable)
    return { code: error.reason, message: error.message, next_action: error.next_action };
  if (error instanceof ToolFailed) return { code: error.code, message: error.message };
  if (error instanceof Unreachable) return { code: "unreachable", message: error.message };
  return { code: "bridge_error", message: error instanceof Error ? error.message : String(error) };
};

let session: Session | undefined;
const live = (): Session => {
  if (session === undefined) throw new Unreachable("the bridge was asked before initialize");
  return session;
};

let asked = 0;
const waiting = new Map<string, (frame: Json) => void>();
const ask = (method: string, params: Json): Promise<Json> => {
  asked += 1;
  const id = `t3-${asked}`;
  const { promise, resolve } = Promise.withResolvers<Json>();
  waiting.set(id, resolve);
  write({ id, method, params });
  return promise.then((reply) => (isRecord(reply["result"]) ? reply["result"] : {}));
};

const follow = (run: Run): void => {
  void followRun(live(), run, { emit: write, ask }).catch((error: unknown) => {
    write({
      method: "t3/settled",
      params: { runId: run.runId, status: "failed", error: failure(error) },
    });
  });
};

const START = s.json<StartInput>({
  type: "object",
  required: ["thread", "turn", "title", "cwd", "model", "runtimeMode", "message"],
});
const RUN = s.json<Run>({ type: "object", required: ["threadId", "runId", "floor", "structured"] });

const titleOf = async (thread: string, fallback: string): Promise<string> =>
  (await readRecord(threadPath(stateDir, ThreadId(thread))))?.name ?? fallback;

const handle = async (method: string, params: Json): Promise<Json> => {
  switch (method) {
    case "initialize": {
      const connected = await connect(systemSeams, { t3, env, home, stateDir });
      session = connected.session;
      return { version: connected.session.version, access: connected.grant.access };
    }
    case "turn/start": {
      if (!conforms(START, params))
        throw new ToolFailed("turn/start", "invalid_request", "bad parameters");
      const input = { ...params, title: await titleOf(params.thread, params.title) };
      const started = await startTurn(live(), input, { stateDir, env });
      const structured = params.outputSchema !== undefined;
      follow({ ...started, structured });
      return started;
    }
    case "turn/follow":
      if (!conforms(RUN, params))
        throw new ToolFailed("turn/follow", "invalid_request", "bad parameters");
      follow(params);
      return {};
    case "turn/steer": {
      const threadId = asText(params["threadId"]) ?? "";
      const steered = await send(live(), {
        threadId,
        message: asText(params["message"]) ?? "",
        mode: "steer",
        clientRequestId: requestId(
          asText(params["thread"]) ?? "",
          asText(params["steer"]) ?? "",
          "steer",
        ),
      });
      return { applied: steered.delivery === "steered" && steered.runId === params["runId"] };
    }
    case "turn/interrupt": {
      const runId = asText(params["runId"]) ?? "";
      const answered = await interrupt(live(), {
        threadId: asText(params["threadId"]) ?? "",
        runId,
        clientRequestId: requestId(asText(params["thread"]) ?? "", runId, "interrupt"),
      });
      return { status: answered.status };
    }
    default:
      throw new ToolFailed(method, "invalid_request", `the bridge answers no ${method}`);
  }
};

for await (const line of console) {
  if (line.trim() === "") continue;
  const frame: unknown = JSON.parse(line);
  if (!isRecord(frame)) continue;
  const id = asText(frame["id"]);
  const method = asText(frame["method"]);
  if (method === undefined) {
    if (id !== undefined) waiting.get(id)?.(frame);
    if (id !== undefined) waiting.delete(id);
    continue;
  }
  const params = isRecord(frame["params"]) ? frame["params"] : {};
  void handle(method, params).then(
    (result) => {
      if (id !== undefined) write({ id, result });
    },
    (error: unknown) => {
      if (id !== undefined) write({ id, error: failure(error) });
    },
  );
}
