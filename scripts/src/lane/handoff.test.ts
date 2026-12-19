import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmod } from "node:fs/promises";
import { connect, type Harness } from "../../sdk.ts";
import { ThreadId } from "../core/primitives/ids.ts";
import { loadRecords, saveRecord, threadPath, withRecord } from "../core/thread-store/store.ts";
import { clientFor, ok, quietAll, testEnv } from "../../tests/support/client.ts";
import { makeRig, type Rig } from "../../tests/support/rig.ts";

let rig: Rig;
let owner: Harness;
const others: Harness[] = [];

beforeEach(() => {
  rig = makeRig();
  owner = clientFor(rig);
});

afterEach(async () => {
  await Promise.all(others.splice(0).map((client) => client.close()));
  await quietAll(owner);
  rig.dispose();
});

// The same state folder, called from another creator: a harness thread or a terminal.
const as = (env: Record<string, string>): Harness => {
  const client = connect({ env: { ...testEnv(rig), ...env }, home: rig.base });
  others.push(client);
  return client;
};

const PR = "o/r#1";

const setUp = async () => {
  const first = ok(await owner.thread_create({ harness: "echo", name: "first", writes: [PR] }));
  const second = ok(await owner.thread_create({ harness: "echo", name: "second" }));
  return { first: first.thread.thread, second: second.thread.thread };
};

const holderOf = async (client: Harness) => {
  const refused = await client.thread_create({ harness: "echo", writes: [PR] });
  return refused.kind === "error" ? refused.error.details?.["holder"] : undefined;
};

test("a second writer is refused, and the owner's handoff makes the second the holder", async () => {
  const { first, second } = await setUp();
  expect(await holderOf(owner)).toBe(first);

  const handed = ok(await owner.writes_handoff({ resource: PR, to: "second" }));

  expect(handed).toMatchObject({ resource: PR, from: first, to: second });
  expect(await holderOf(owner)).toBe(second);
});

test("the holding thread itself may hand its resource on", async () => {
  const { first, second } = await setUp();
  const holder = as({ FAP_DRIVERS_THREAD: first });

  expect(ok(await holder.writes_handoff({ resource: PR, to: second }))).toMatchObject({
    to: second,
  });
  expect(await holderOf(owner)).toBe(second);
});

test("a third party is refused not_permitted and the hold is unchanged", async () => {
  const { first, second } = await setUp();
  const terminal = as({ HC_TERMINAL_ID: "someone-else" });
  const otherThread = as({ FAP_DRIVERS_THREAD: second });

  for (const caller of [terminal, otherThread]) {
    expect(await caller.writes_handoff({ resource: PR, to: second })).toEqual({
      kind: "error",
      error: expect.objectContaining({
        code: "scope_denied",
        details: { reason: "not_permitted", holder: first },
      }),
    });
  }
  expect(await holderOf(owner)).toBe(first);
});

test("a handoff of a resource nobody writes, or to a thread that is not live, is refused", async () => {
  await setUp();
  expect(await owner.writes_handoff({ resource: "o/r#9", to: "second" })).toMatchObject({
    kind: "error",
    error: { code: "not_found" },
  });
  expect(await owner.writes_handoff({ resource: PR, to: "nobody" })).toMatchObject({
    kind: "error",
    error: { code: "not_found" },
  });
});

test("a handoff to the thread that already holds the resource is refused", async () => {
  await setUp();
  expect(await owner.writes_handoff({ resource: PR, to: "first" })).toMatchObject({
    kind: "error",
    error: { code: "invalid_arguments" },
  });
});

test("a GitHub reference is one resource in any case (QA-HARNESS-10)", async () => {
  ok(await owner.thread_create({ harness: "echo", writes: ["Org/Repo#1"] }));
  expect(await owner.thread_create({ harness: "echo", writes: ["org/repo#1"] })).toMatchObject({
    kind: "error",
    error: { code: "writes_held" },
  });
});

// The old holder's record cannot be saved: its folder is read-only for the second save.
const failingSecondSave = async (thread: string, run: () => Promise<unknown>) => {
  const dir = threadPath(owner.settings.stateDir, ThreadId(thread));
  await chmod(dir, 0o500);
  try {
    return await run();
  } finally {
    await chmod(dir, 0o700);
  }
};

test("a handoff whose second save fails answers both holders and the repair, and a repair handoff dedupes (QA-HARNESS-17, -16)", async () => {
  const { first, second } = await setUp();

  const partial = await failingSecondSave(first, () =>
    owner.writes_handoff({ resource: PR, to: "second" }),
  );

  expect(partial).toMatchObject({
    kind: "error",
    error: {
      code: "writes_held",
      details: { reason: "handoff_partial", holders: [first, second] },
    },
  });
  expect(await holderOf(owner)).toBeDefined();

  ok(await owner.writes_handoff({ resource: PR, to: "second" }));
  expect(await holderOf(owner)).toBe(second);
  const records = await loadRecords(owner.settings.stateDir);
  expect(records.find((each) => each.thread === second)?.writes).toEqual([PR]);
  const old = records.find((each) => each.thread === first);
  expect(old).toBeDefined();
  expect(old?.writes ?? []).toEqual([]);
});

const writers = async () =>
  (await loadRecords(owner.settings.stateDir))
    .filter((record) => record.closed_at === undefined && record.writes?.includes(PR))
    .map((record) => record.thread)
    .sort();

test("a partial handoff cannot move to a third writer until repaired", async () => {
  const { first, second } = await setUp();
  const third = ok(await owner.thread_create({ harness: "echo", name: "third" })).thread.thread;
  await failingSecondSave(first, () => owner.writes_handoff({ resource: PR, to: second }));
  const both = [first, second].sort();
  expect(await writers()).toEqual(both);
  expect(await owner.writes_handoff({ resource: PR, to: third })).toMatchObject({
    kind: "error",
    error: {
      code: "writes_held",
      details: { reason: "handoff_partial", holders: expect.arrayContaining(both) },
    },
  });
  expect(await writers()).toEqual(both);
  ok(await owner.writes_handoff({ resource: PR, to: first }));
  expect(await writers()).toEqual([first]);
  ok(await owner.writes_handoff({ resource: PR, to: third }));
  expect(await writers()).toEqual([third]);
});

test("a legacy three-holder record set cannot report a successful two-record repair", async () => {
  const { first, second } = await setUp();
  const third = ok(await owner.thread_create({ harness: "echo", name: "third" })).thread.thread;
  const state = owner.settings.stateDir;
  for (const id of [second, third]) {
    await withRecord(state, ThreadId(id), (record) =>
      saveRecord(state, { ...record, writes: [PR] }),
    );
  }
  const all = [first, second, third].sort();
  expect(await owner.writes_handoff({ resource: PR, to: second })).toMatchObject({
    kind: "error",
    error: {
      code: "writes_held",
      details: { reason: "handoff_partial", holders: expect.arrayContaining(all) },
    },
  });
  expect(await writers()).toEqual(all);
  ok(await owner.thread_close({ thread: third }));
  ok(await owner.writes_handoff({ resource: PR, to: second }));
  expect(await writers()).toEqual([second]);
});
