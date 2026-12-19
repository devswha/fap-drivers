import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The v2 half of the ACP stand-in (support/fake-acp.ts): it picks v2 at initialize when the host
// asks for it, answers in v2's shapes, accepts a prompt with a reply naming the user message,
// reports the turn through state_update and ends it at `idle` with the stop reason, runs a prompt
// resent with its idempotency key once, steers a turn with a second prompt, and cancels to idle.

type Json = Readonly<Record<string, unknown>>;
const FAKE = join(import.meta.dir, "support", "fake-acp.ts");
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const agent = (options: Json = {}, mode = "") => {
  const dir = mkdtempSync(join(tmpdir(), "fake-acp-v2-"));
  dirs.push(dir);
  const hold = join(dir, "release");
  const child = Bun.spawn(["bun", FAKE], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "inherit",
    env: {
      ...process.env,
      FAKE_ACP: JSON.stringify(options),
      HARNESS_KIT_MODE: mode,
      HARNESS_KIT_HOLD: hold,
    },
  });
  const seen: Json[] = [];
  const waiters: { readonly match: (frame: Json) => boolean; readonly done: () => void }[] = [];
  void (async () => {
    let rest = "";
    for await (const bytes of child.stdout) {
      rest += new TextDecoder().decode(bytes);
      const lines = rest.split("\n");
      rest = lines.pop() ?? "";
      for (const line of lines.filter((each) => each !== "")) {
        const frame: Json = JSON.parse(line);
        seen.push(frame);
        for (const waiter of waiters.filter((each) => each.match(frame))) waiter.done();
      }
    }
  })();
  // Every wait is bounded, so a stand-in that never answers fails the test instead of hanging it.
  const until = (match: (frame: Json) => boolean): Promise<Json> => {
    const found = seen.find(match);
    if (found !== undefined) return Promise.resolve(found);
    const { promise, resolve, reject } = Promise.withResolvers<Json>();
    const timer = setTimeout(() => reject(new Error("the stand-in never sent the frame")), 10_000);
    waiters.push({
      match,
      done: () => {
        clearTimeout(timer);
        resolve(seen.find(match) ?? {});
      },
    });
    return promise;
  };
  const send = (frame: Json): void => {
    void child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...frame })}\n`);
    void child.stdin.flush();
  };
  const call = (id: number, method: string, params: Json): Promise<Json> => {
    send({ id, method, params });
    return until((frame) => frame["id"] === id && frame["method"] === undefined);
  };
  const close = async () => {
    void child.stdin.end();
    child.kill();
    await child.exited;
  };
  return { seen, until, send, call, close };
};

const v2Init = { protocolVersion: 2, info: { name: "host", version: "1" }, capabilities: {} };
const stateOf = (frame: Json): Json | undefined => {
  const params = frame["params"];
  const update =
    typeof params === "object" && params !== null ? Reflect.get(params, "update") : undefined;
  return typeof update === "object" &&
    update !== null &&
    Reflect.get(update, "sessionUpdate") === "state_update"
    ? update
    : undefined;
};
const idle = (frame: Json) => stateOf(frame)?.["state"] === "idle";

const opened = async (fake: ReturnType<typeof agent>): Promise<string> => {
  await fake.call(1, "initialize", v2Init);
  const made = await fake.call(2, "session/new", { cwd: "/work", mcpServers: [] });
  const result = made["result"];
  const id =
    typeof result === "object" && result !== null ? Reflect.get(result, "sessionId") : undefined;
  if (typeof id !== "string") throw new Error("no session");
  return id;
};

test("asked for v2 it answers in v2's shape; asked below what it serves it answers -32022", async () => {
  const fake = agent({ versions: [2] });
  try {
    expect(await fake.call(1, "initialize", v2Init)).toMatchObject({
      result: {
        protocolVersion: 2,
        info: { name: "fake-acp", version: "1.0.0" },
        capabilities: expect.any(Object),
        authMethods: [],
      },
    });
    expect(await fake.call(2, "initialize", { ...v2Init, protocolVersion: 1 })).toMatchObject({
      error: { code: -32022, data: { requested: 1, supported: [2] } },
    });
    expect(await fake.call(3, "initialize", { ...v2Init, protocolVersion: 3 })).toMatchObject({
      result: { protocolVersion: 2 },
    });
  } finally {
    await fake.close();
  }
});

test("a v2 prompt is accepted with the user message's id, and the turn ends at idle", async () => {
  const fake = agent();
  try {
    const sessionId = await opened(fake);
    const accepted = await fake.call(3, "session/prompt", {
      sessionId,
      prompt: [{ type: "text", text: "hi" }],
    });
    const ended = await fake.until(idle);

    expect(accepted).toMatchObject({ result: { messageId: expect.any(String) } });
    expect(stateOf(ended)).toMatchObject({ state: "idle", stopReason: "end_turn" });
    const kinds = fake.seen.flatMap((frame) => {
      const params = frame["params"];
      const update =
        typeof params === "object" && params !== null ? Reflect.get(params, "update") : undefined;
      return typeof update === "object" && update !== null
        ? [Reflect.get(update, "sessionUpdate")]
        : [];
    });
    expect(kinds).toEqual(["user_message", "state_update", "agent_message_chunk", "state_update"]);
    expect(await fake.call(4, "session/load", { sessionId })).toMatchObject({
      error: { code: -32601 },
    });
  } finally {
    await fake.close();
  }
});

test("a prompt resent with its idempotency key is answered once and runs once", async () => {
  const fake = agent();
  try {
    const sessionId = await opened(fake);
    const asked = { sessionId, prompt: [{ type: "text", text: "once" }], idempotencyKey: "k1" };
    const first = await fake.call(3, "session/prompt", asked);
    await fake.until(idle);
    const again = await fake.call(4, "session/prompt", asked);

    expect(again["result"]).toEqual(first["result"]);
    expect(fake.seen.filter(idle)).toHaveLength(1);
  } finally {
    await fake.close();
  }
});

test("a second prompt while a turn runs steers it, and a cancel ends a held turn cancelled", async () => {
  const fake = agent({}, "hold");
  try {
    const sessionId = await opened(fake);
    await fake.call(3, "session/prompt", { sessionId, prompt: [{ type: "text", text: "go" }] });
    await fake.until((frame) => stateOf(frame)?.["state"] === "running");
    const steered = await fake.call(4, "session/prompt", {
      sessionId,
      prompt: [{ type: "text", text: "left" }],
    });
    expect(steered).toMatchObject({ result: { messageId: expect.any(String) } });
    fake.send({ method: "session/cancel", params: { sessionId } });

    expect(stateOf(await fake.until(idle))).toMatchObject({ stopReason: "cancelled" });
  } finally {
    await fake.close();
  }
});

test("a typed config value is applied and answered with every option, held for the process", async () => {
  const MODE = {
    id: "mode",
    category: "mode",
    type: "select",
    currentValue: "default",
    options: [],
  };
  const fake = agent({ config_options: [MODE] });
  try {
    const session = await opened(fake);
    const set = (id: number, value: unknown, type?: string) =>
      fake.call(id, "session/set_config_option", {
        sessionId: session,
        configId: "mode",
        ...(type === undefined ? {} : { type }),
        value,
      });
    expect(await set(3, "acceptEdits", "id")).toMatchObject({
      result: { configOptions: [{ ...MODE, currentValue: "acceptEdits" }] },
    });
    // An untyped value is refused, as the v2 schema refuses it, and changes nothing held.
    expect(await set(4, "plan")).toMatchObject({ error: { code: -32602 } });
    const again = await fake.call(5, "session/new", { cwd: "/work", mcpServers: [] });
    expect(again).toMatchObject({
      result: { configOptions: [{ ...MODE, currentValue: "acceptEdits" }] },
    });
  } finally {
    await fake.close();
  }
});
