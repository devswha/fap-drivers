#!/usr/bin/env bun
import { FAIL_TEXT, holdReply, holdTurn, recordFact } from "../../src/conformance/protocol.ts";
import { existsSync, rmSync } from "node:fs";
import { asText, isRecord } from "../../src/core/disk/files.ts";
import {
  answerText,
  approvalFact,
  APPROVALS,
  approving,
  env,
  field,
  INITIALIZED_RESULT,
  load,
  MESSAGE,
  MODELS,
  modes,
  recordConversation,
  recordExtra,
  serveSocket,
  startedAt,
  save,
  textOf,
  THREAD,
  usage,
  type Frame,
  type Thread,
  type Turn,
} from "./fake-codex-app-wire.ts";

// A stand-in for `codex app-server`, built from the recorded wire in
// tests/fixtures/wire/codex-app-session.ndjson (codex 0.172.0). It serves one conversation on
// stdio (`app-server [args]`), or one per WebSocket connection on a Unix socket
// (`--listen unix://<path>`), the way a running server does. Threads live in files under
// $CODEX_HOME, so a resume or a fork in another process finds them. It follows the conformance
// protocol in src/conformance/protocol.ts; per conversation it records one launch fact when the
// thread is opened, with the resumed thread id as its session, and one query fact for each
// request that follows a settled turn. In mode `approve` every turn first raises one request of
// each approval kind and records the answer. Its own switch: FAKE_CODEX_APP_DROP=<file> drops the
// connection mid-turn after reporting an error, once, while that file exists (it is removed).

const args = process.argv.slice(2);
const listen = args[0] === "--listen" ? args[1]?.replace(/^unix:\/\//, "") : undefined;

type Live = {
  readonly turn: Turn;
  readonly steers: string[];
  readonly stop: () => void;
  stopped: boolean;
};

const conversation = (
  write: (frame: Frame) => void,
  launchArgv: readonly string[],
  drop: () => void,
  probing: boolean,
) => {
  let thread: Thread | undefined;
  let active: Live | undefined;
  let settled = false;
  const pending = new Map<string, (reply: Frame) => void>();
  const notify = (method: string, body: Frame): void =>
    write({ method, params: { threadId: thread?.id, ...body } });
  const reply = (id: unknown, result: Frame): void => write({ id, result });
  const refuse = (id: unknown, message: string, code = -32600): void =>
    write({ id, error: { code, message } });
  let resumed = false;
  const opened = (next: Thread, resuming: boolean): void => {
    resumed = resuming;
    thread = next;
    save(next);
    recordConversation(
      launchArgv,
      resuming ? next.id : undefined,
      probing ? "app-server-own" : "app-server",
    );
  };
  const ask = (method: string, body: Frame): Promise<Frame> => {
    const id = `srv-${crypto.randomUUID()}`;
    const { promise, resolve } = Promise.withResolvers<Frame>();
    pending.set(id, resolve);
    write({ id, method, params: { threadId: thread?.id, ...body } });
    return promise;
  };
  const run = async (
    current: Thread,
    turn: Turn,
    message: string,
    schema: boolean,
  ): Promise<void> => {
    const stop = Promise.withResolvers<void>();
    const live: Live = { turn, steers: [], stop: stop.resolve, stopped: false };
    active = live;
    notify("turn/started", { turn: { ...turn, items: [] } });
    const fault = env["FAKE_CODEX_APP_DROP"];
    if (fault !== undefined && existsSync(fault)) {
      rmSync(fault);
      notify("error", {
        turnId: turn.id,
        willRetry: false,
        error: { message: "the fake dropped the connection" },
      });
      drop();
      return;
    }
    for (const approval of approving ? APPROVALS : []) {
      const answer = await ask(approval.method, {
        turnId: turn.id,
        itemId: crypto.randomUUID(),
        ...approval.body,
      });
      recordFact(env, approvalFact(approval, answer));
    }
    const failed = modes.has("fail") || (schema && modes.has("bad_json"));
    if (!failed) await holdTurn(env, stop.promise);
    if (failed)
      notify("error", { turnId: turn.id, willRetry: false, error: { message: FAIL_TEXT } });
    if (!failed && !live.stopped) {
      const steered = live.steers.map((steer) => ` steer: ${steer}`).join("");
      const item = {
        ...MESSAGE,
        id: `msg_${turn.id}`,
        text: `${answerText(message, schema)}${steered}`,
      };
      turn.items.push(item);
      notify("item/completed", { turnId: turn.id, item });
      notify("thread/tokenUsage/updated", {
        turnId: turn.id,
        tokenUsage: { total: usage, last: usage },
      });
    }
    turn.status = failed ? "failed" : live.stopped ? "interrupted" : "completed";
    save(current);
    active = undefined;
    settled = true;
    notify("turn/completed", { turn: { ...turn, error: failed ? { message: FAIL_TEXT } : null } });
  };
  const handle = async (id: unknown, method: string, body: Frame): Promise<void> => {
    switch (method) {
      case "initialize":
        // Every stdio process says it lives before any role is known; a launch fact marks one that
        // went on to serve a conversation.
        // A "probe" fact says this process started and answered the handshake (with its started_at, so
        // a leak is visible); a "launch" fact says this process opened a conversation. A pid with both
        // is a runner, a pid with only a probe fact is a probe. The kit counts launch facts for C01,
        // C03, C16 and C20 and uses both kinds only for its leftover and survivor checks, so nothing
        // is counted twice.
        if (probing) recordFact(env, { kind: "probe", ...startedAt() });
        recordFact(env, { kind: "ready" });
        return reply(id, INITIALIZED_RESULT);
      case "initialized":
        return undefined;
      case "thread/start":
        opened({ id: crypto.randomUUID(), turns: [] }, false);
        return reply(id, { thread: { ...THREAD, id: thread?.id, cwd: body["cwd"] } });
      case "thread/resume":
        opened(load(asText(body["threadId"]) ?? ""), true);
        return reply(id, { thread: { ...THREAD, id: thread?.id, turns: thread?.turns } });
      case "thread/fork": {
        const fork = {
          id: crypto.randomUUID(),
          turns: structuredClone(load(asText(body["threadId"]) ?? "").turns),
        };
        save(fork);
        recordFact(env, { kind: "fork", source: asText(body["threadId"]) ?? "", copy: fork.id });
        return reply(id, { thread: { ...THREAD, id: fork.id } });
      }
      case "turn/start": {
        if (thread === undefined) return refuse(id, "no thread is open");
        const turn: Turn = { id: crypto.randomUUID(), status: "inProgress", items: [] };
        // What this prompt runs with, tied to its turn and text, as the kit matches each to its prompt.
        recordExtra({
          kind: "settings",
          model: asText(body["model"]) ?? "",
          reasoning: asText(body["effort"]) ?? "",
          turn: turn.id,
          prompt: textOf(body),
        });
        thread.turns.push(turn);
        save(thread);
        reply(id, { turn: { ...turn } });
        settled = false;
        void run(thread, turn, textOf(body), body["outputSchema"] !== undefined);
        return undefined;
      }
      case "turn/steer": {
        if (
          active === undefined ||
          modes.has("ignore_steer") ||
          body["expectedTurnId"] !== active.turn.id
        ) {
          return refuse(id, "no active turn to steer");
        }
        active.steers.push(textOf(body));
        return reply(id, { turnId: active.turn.id });
      }
      case "turn/interrupt":
        if (body["threadId"] !== thread?.id || body["turnId"] !== active?.turn.id) {
          return refuse(id, "no such turn to interrupt");
        }
        if (active !== undefined) {
          active.stopped = true;
          active.stop();
        }
        return reply(id, {});
      case "thread/turns/list":
        // A conversation that resumed a thread and reads its turns is collecting a cut turn: the
        // newest one, named so the kit can tie the collection to that turn.
        if (resumed && thread !== undefined && body["threadId"] === thread.id) {
          const cut = load(thread.id).turns.at(-1)?.id ?? "";
          recordExtra({ kind: "resume", session: thread.id, turn: cut });
        }
        return reply(id, {
          data: load(asText(body["threadId"]) ?? "").turns.toReversed(),
          nextCursor: null,
        });
      case "thread/name/set":
        if (body["threadId"] !== thread?.id) return refuse(id, "no such thread to name");
        reply(id, {});
        return notify("thread/name/updated", { threadName: asText(body["name"]) ?? null });
      case "account/read":
        return reply(id, { account: { type: "apiKey" }, requiresOpenaiAuth: true });
      case "model/list":
        return reply(id, { data: MODELS, nextCursor: null });
      default:
        return refuse(id, `unknown method ${method}`, -32601);
    }
  };
  const line = async (text: string): Promise<void> => {
    if (text.trim() === "") return;
    recordFact(env, { kind: "stdin", text });
    const frame: unknown = JSON.parse(text);
    if (!isRecord(frame)) return;
    const method = asText(frame["method"]);
    if (method === undefined) {
      pending.get(String(frame["id"]))?.(frame);
      return;
    }
    if (settled && frame["id"] !== undefined && method !== "turn/start") {
      recordExtra({ kind: "query", method });
      await holdReply(env);
    }
    await handle(frame["id"], method, field(frame, "params"));
  };
  return line;
};

if (listen === undefined) {
  // The drop exits only once what was written before it has reached stdout, so the error the
  // client is meant to read is never lost to the exit.
  let flushed = Promise.resolve();
  const served = conversation(
    (frame) => {
      const written = Promise.withResolvers<void>();
      process.stdout.write(`${JSON.stringify(frame)}\n`, () => written.resolve());
      flushed = written.promise;
    },
    args,
    () => void flushed.then(() => process.exit(1)),
    true,
  );
  for await (const text of console) await served(text);
} else {
  serveSocket(listen, (send, drop) => conversation(send, [], drop, false));
}
