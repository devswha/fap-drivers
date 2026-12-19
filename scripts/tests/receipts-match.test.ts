import { FIXTURE_DEVICE } from "./support/thread-tools.ts";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync } from "node:fs";
import { join } from "node:path";
import { connect } from "../sdk.ts";
import { waitForFile } from "../src/core/disk/files.ts";
import { threadPath } from "../src/core/thread-store/store.ts";
import { loadPointers } from "../src/device/pointers.ts";
import type { ToolCall } from "../src/device/tools-port.ts";
import { ok, quiet, quietAll, testEnv, WAIT_MS } from "./support/client.ts";
import { omoClient, sessionText, standInOmo } from "./support/omo-stand-in.ts";
import { makeReach } from "./support/reach.ts";
import { makeRig, type Rig } from "./support/rig.ts";
import { toolsWith } from "./support/thread-tools.ts";

const PROD = "00000000000040008000000000000002";
const OPENED = "01a21400-0000-7000-8000-0000000000a1";
const unknown = { kind: "error", error: { details: { reason: "delivery_unknown" } } };

let rig: Rig;

beforeEach(() => {
  rig = makeRig();
});

afterEach(() => {
  rig.release();
  rig.dispose();
});

const refusing =
  (asked: Record<string, unknown>[], op: string, error: object): ToolCall =>
  async (args) => {
    asked.push({ op, ...args });
    return { details: { result: { kind: "error", error } } };
  };

test("a create whose receiver names the thread it opened before failing keeps that thread, its pointer and its key", async () => {
  const asked: Record<string, unknown>[] = [];
  const tools = {
    ...toolsWith(asked),
    thread_create: refusing(asked, "thread_create", {
      code: "alias_not_found",
      message: "the alias registry lost the claim",
      details: { thread: "dur-new-on-b" },
    }),
  };
  const client = connect({ env: testEnv(rig), home: rig.base, tools });

  const made = await client.device("far-box").thread_create({ harness: "omo", name: "late" });
  const pointers = await loadPointers(client.settings.stateDir);

  expect(made).toMatchObject({
    ...unknown,
    error: { details: { thread: "dur-new-on-b", idempotency_key: asked[0]?.["idempotency_key"] } },
  });
  expect(pointers).toMatchObject([{ thread: "dur-new-on-b", name: "late" }]);
});

test("a create refused by a lookup that names no thread leaves no pointer", async () => {
  const asked: Record<string, unknown>[] = [];
  const tools = {
    ...toolsWith(asked),
    thread_create: refusing(asked, "thread_create", { code: "not_found", message: "no device" }),
  };
  const client = connect({ env: testEnv(rig), home: rig.base, tools });

  const made = await client.device("far-box").thread_create({ harness: "omo", name: "none" });

  expect(made).toMatchObject({ kind: "error", error: { code: "not_found" } });
  expect(await loadPointers(client.settings.stateDir)).toEqual([]);
});

test("a send the receiver stored but answered with a plain refusal is unknown, never a refusal to resend", async () => {
  const reach = makeReach(rig, "hc");
  const client = reach.client();
  const made = ok(await client.device("far-box").thread_create({ harness: "echo", prompt: "a" }));
  const { thread } = made.thread;
  ok(await client.thread_read({ thread: `far-box/${thread}`, wait_ms: WAIT_MS }));
  const hc = join(rig.base, "reach-bin", "hc");
  const refusal = '{"kind":"error","error":{"code":"unsupported","message":"no runner"}}';
  const PATH = reach.program(
    "hc",
    `out=$("${hc}" "$@"); code=$?\ncase "$*" in *thread_send*) printf '%s' '${refusal}'; exit 0;; esac\nprintf '%s' "$out"; exit $code`,
  );

  const sent = await reach.client({ PATH }).thread_send({ thread, message: "once" });
  const far = ok(await client.thread_read({ thread: `far-box/${thread}`, wait_ms: WAIT_MS }));

  expect(sent).toMatchObject(unknown);
  expect(far.thread).toMatchObject({ turns: 2 });
  await quietAll(reach.there);
});

test("a second create of a key with other arguments is a conflict, the first pointer unchanged", async () => {
  const asked: Record<string, unknown>[] = [];
  const client = connect({ env: testEnv(rig), home: rig.base, tools: toolsWith(asked) });
  const far = client.device("far-box");
  ok(await far.thread_create({ harness: "omo", name: "one", idempotency_key: "k" }));
  const before = await loadPointers(client.settings.stateDir);

  const renamed = await far.thread_create({ harness: "omo", prompt: "hi", idempotency_key: "k" });
  const echo = await far.thread_create({ harness: "echo", name: "one", idempotency_key: "k" });

  expect(renamed).toMatchObject({ kind: "error", error: { code: "idempotency_conflict" } });
  expect(echo).toMatchObject({ kind: "error", error: { code: "idempotency_conflict" } });
  expect(await loadPointers(client.settings.stateDir)).toEqual(before);
  expect(asked.filter((call) => call["op"] === "thread_create")).toHaveLength(1);
});

for (const [answer, expected] of [
  ['{"kind":"ok","closed":false,"reason":"not_live"}', { kind: "error" }],
  ['{"kind":"ok"}', unknown],
] as const) {
  test(`a close omo answers ${answer} is not closed, and the thread stays usable`, async () => {
    const client = omoClient(
      rig,
      standInOmo(rig, "remote close", false, { stdout: answer, code: 0 }),
    );
    const { thread } = ok(
      await client.device(PROD).thread_create({ harness: "omo", prompt: "one" }),
    ).thread;
    await quiet(client, thread);

    const closed = await client.thread_close({ thread });
    const listed = ok(await client.thread_list({ all_scope: true })).threads;

    expect(closed).toMatchObject(expected);
    expect(listed).toMatchObject([{ thread, status: "idle" }]);
    ok(await client.thread_send({ thread, message: "two" }));
    await quiet(client, thread);
  }, 60_000);
}

test("a send whose runner cannot be started after its turn was stored is unknown, not a raw failure", async () => {
  const client = connect({ env: testEnv(rig), home: rig.base });
  const { thread } = ok(await client.thread_create({ harness: "echo", prompt: "one" })).thread;
  await quiet(client, thread);
  const dir = threadPath(client.settings.stateDir, thread);
  chmodSync(dir, 0o555);
  try {
    const sent = await client.thread_send({ thread, message: "two" });

    expect(sent).toMatchObject(unknown);
  } finally {
    chmodSync(dir, 0o755);
  }
  expect(ok(await client.thread_list({ all_scope: true })).threads).toMatchObject([
    { thread, turns: 2 },
  ]);
});

test("a reasoning level the receiver refuses keeps its code and its next action", async () => {
  const asked: Record<string, unknown>[] = [];
  const next_action = "Pick one of off, low, high.";
  const tools = {
    ...toolsWith(asked),
    thread_set_reasoning: refusing(asked, "thread_set_reasoning", {
      code: "thinking_level_unsupported",
      message: "xhigh is not offered",
      next_action,
      details: { levels: ["off", "low", "high"] },
    }),
  };
  const client = connect({ env: testEnv(rig), home: rig.base, tools });
  ok(await client.device("far-box").thread_create({ harness: "omo", name: "job" }));

  const set = await client.thread_set_reasoning({ thread: "job", level: "xhigh" });

  expect(set).toMatchObject({
    kind: "error",
    error: { next_action, details: { tool_code: "thinking_level_unsupported" } },
  });
  expect(JSON.stringify(set)).not.toContain("delivery_unknown");
});

test("a tools create with no name, alias or prompt is refused before anything is made", async () => {
  const asked: Record<string, unknown>[] = [];
  const client = connect({ env: testEnv(rig), home: rig.base, tools: toolsWith(asked) });

  const made = await client.device("far-box").thread_create({ harness: "omo" });

  expect(made).toMatchObject({ kind: "error", error: { code: "invalid_arguments" } });
  expect(await loadPointers(client.settings.stateDir)).toEqual([]);
  expect(asked).toEqual([]);
});

test("two creates of one key at once share one pointer", async () => {
  const client = connect({ env: testEnv(rig), home: rig.base, tools: toolsWith([]) });
  const far = client.device("far-box");
  const input = { harness: "omo", name: "twin", idempotency_key: "k" } as const;

  const [first, second] = await Promise.all([far.thread_create(input), far.thread_create(input)]);

  const pointers = await loadPointers(client.settings.stateDir);
  expect(pointers).toHaveLength(1);
  const pointerOf = (made: object) => ("pointer" in made ? made.pointer : undefined);
  expect([pointerOf(ok(first)), pointerOf(ok(second))]).toEqual([pointers[0]?.id, pointers[0]?.id]);
  expect(ok(await client.thread_read({ thread: "twin" })).address).toBe(
    `${FIXTURE_DEVICE}/${OPENED}`,
  );
});

test("a read answered after its thread was closed does not bring the pointer back", async () => {
  const asked: Record<string, unknown>[] = [];
  const base = toolsWith(asked);
  let reading: () => void = () => undefined;
  const started = new Promise<void>((resolve) => {
    reading = resolve;
  });
  let answer: () => void = () => undefined;
  const held = new Promise<void>((resolve) => {
    answer = resolve;
  });
  const tools = {
    ...base,
    thread_read: (async (args) => {
      reading();
      await held;
      return base.thread_read(args);
    }) satisfies ToolCall,
  };
  const client = connect({ env: testEnv(rig), home: rig.base, tools });
  ok(await client.device("far-box").thread_create({ harness: "omo", name: "job" }));

  const read = client.thread_read({ thread: "job" });
  await started;
  ok(await client.thread_close({ thread: "job" }));
  answer();
  await read;

  expect(await loadPointers(client.settings.stateDir)).toEqual([]);
});

for (const [said, expected] of [
  [
    { stdout: '{"kind":"ok","interrupted":false}', code: 0 },
    { kind: "ok", interrupted: false },
  ],
  [{ code: 255 }, unknown],
] as const) {
  test(`an interrupt omo answers ${said.stdout ?? "with nothing"} leaves the turn running to its own end`, async () => {
    rig.hold();
    const client = omoClient(rig, standInOmo(rig, "remote interrupt", false, said));
    const { thread } = ok(
      await client.device(PROD).thread_create({ harness: "omo", prompt: "hold" }),
    ).thread;
    expect(await waitForFile(rig.held, WAIT_MS)).toBe(true);

    const stopped = await client.thread_interrupt({ thread });
    const during = ok(await client.thread_read({ thread }));
    rig.release();
    const after = ok(await client.thread_read({ thread, wait_ms: WAIT_MS }));

    expect(stopped).toMatchObject(expected);
    expect(during.turn).toMatchObject({ turn_id: "t0001", status: "running" });
    expect(after.turn).toMatchObject({ turn_id: "t0001", status: "success" });
    expect(JSON.parse(sessionText())).toMatchObject({ interrupted: false });
  });
}
