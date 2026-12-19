import { afterEach, beforeEach, expect, test } from "bun:test";
import type { Harness } from "../sdk.ts";
import { isRecord } from "../src/core/files.ts";
import { clientFor, ok, quiet, quietAll } from "./support/client.ts";
import { makeRig, type Rig } from "./support/rig.ts";

// The read and the fields shared with omo's thread contract (code-yeongyu/oh-my-openagent#15221):
// items with their text, state and has_more on every read, permission_preset at create, and a
// name no call declares refused with the call to make instead.

let rig: Rig;
let client: Harness;

beforeEach(() => {
  rig = makeRig();
  client = clientFor(rig);
});

afterEach(async () => {
  await quietAll(client);
  rig.release();
  rig.dispose();
});

const twoTurns = async (): Promise<string> => {
  const { thread } = ok(await client.thread_create({ harness: "echo", prompt: "one" })).thread;
  await quiet(client, thread);
  ok(await client.thread_send({ thread, message: "two" }));
  await quiet(client, thread);
  return thread;
};

test("a read answers each item with its text, the thread's state, and whether older ones stay unread", async () => {
  const thread = await twoTurns();

  const whole = ok(await client.thread_read({ thread }));
  const newest = ok(await client.thread_read({ thread, limit: 1 }));
  const older = ok(
    await client.thread_read({ thread, cursor: String(newest.next_cursor), limit: 200 }),
  );

  if (!("state" in whole) || !("state" in newest) || !("state" in older)) {
    throw new Error("a read of this machine's thread answers its state");
  }
  expect(whole).toMatchObject({ state: "idle", has_more: false, truncated: false });
  expect(whole.items.length).toBeGreaterThan(1);
  expect(whole.items.map((item) => item.text)).toEqual(whole.items.map((item) => item.content));
  expect(newest).toMatchObject({ state: "idle", has_more: true, items: [whole.items.at(-1)] });
  expect(older.items).toEqual(whole.items.slice(0, -1));
  expect(older.has_more).toBe(false);
});

test("a limit outside 1 to 200 is refused before anything is read", async () => {
  const thread = await twoTurns();

  expect(await client.thread_read({ thread, limit: 201 })).toMatchObject({
    kind: "error",
    error: { code: "invalid_arguments", message: "limit must be an integer from 1 to 200." },
  });
});

test("permission_preset at create is the preset the thread runs and reports", async () => {
  const created = ok(
    await client.thread_create({ harness: "echo", permission_preset: "auto", prompt: "hi" }),
  );
  await quiet(client, created.thread.thread);

  const read = ok(await client.thread_read({ thread: created.thread.thread }));

  expect(created.thread.permission_preset).toBe("auto");
  expect(read.thread).toMatchObject({ permission_preset: "auto" });
});

test("a name no read declares is refused with the corrected call, which then reads", async () => {
  const thread = await twoTurns();

  const refused = await client.call("thread_read", { thread, max_items: 1 });
  const corrected =
    refused.kind === "error" ? refused.error.details?.["corrected_call"] : undefined;

  expect(refused).toMatchObject({
    kind: "error",
    error: {
      code: "invalid_arguments",
      message: "Unknown parameter: max_items.",
      next_action: `Call thread_read(${JSON.stringify({ thread, limit: 1 })}).`,
      details: { unknown: ["max_items"], corrected_call: { thread, limit: 1 } },
    },
  });
  if (!isRecord(corrected)) throw new Error("the refusal carries a corrected call");
  expect(await client.call("thread_read", corrected)).toMatchObject({
    kind: "ok",
    items: [{ role: "assistant" }],
  });
});
