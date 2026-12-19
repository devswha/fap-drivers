import { afterEach, beforeEach, expect, test } from "bun:test";
import { join } from "node:path";
import { connect } from "../sdk.ts";
import { savePointer } from "../src/device/pointers.ts";
import { testEnv } from "./support/client.ts";
import { makeRig, type Rig } from "./support/rig.ts";
import { toolsWith } from "./support/thread-tools.ts";

// A tools pointer written before receivers were recorded: only its placement spelling and thread.

const U = "01a21400-0000-7000-8000-0000000000a1";

let rig: Rig;

beforeEach(() => {
  rig = makeRig();
});

afterEach(() => {
  rig.dispose();
});

const legacy = (name: string, thread: string) =>
  savePointer(join(rig.base, "state"), {
    id: Bun.randomUUIDv7(),
    kind: "omo-threads",
    device: "far-box",
    thread,
    harness: "omo",
    name,
    idempotency_key: `k-${name}`,
    state: "open",
    last_seen: null,
  });

test("a legacy pointer the tools list without a device is listed and read at one address", async () => {
  await rig.thread({ mode: "print" });
  await legacy("kept", U);
  await legacy("odd", "th-9");
  const threads = [U, "th-9"].map((thread) => ({ thread, state: "idle" }));
  const tools = {
    ...toolsWith([]),
    thread_list: async () => ({ details: { result: { kind: "ok", threads } } }),
  };
  const client = connect({ env: testEnv(rig), home: rig.base, tools });

  const listed = await client.thread_list();
  const read = await client.thread_read({ thread: "kept" });
  const odd = await client.thread_read({ thread: "odd" });

  expect(listed).toMatchObject({ kind: "ok" });
  const rows = listed.kind === "ok" ? listed.threads : [];
  expect(rows).toHaveLength(3);
  expect(rows).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ thread: `far-box/${U}`, device: "far-box", state: "open" }),
      expect.objectContaining({ name: "odd", reason: "not_a_whole_id" }),
    ]),
  );
  expect(read).toMatchObject({ kind: "ok", address: `far-box/${U}` });
  expect(odd).toMatchObject({ kind: "error", error: { details: { reason: "not_a_whole_id" } } });
});
