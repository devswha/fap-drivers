import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { connect, type Harness } from "../sdk.ts";
import { resolveSettings } from "../src/core/env-secrets/env.ts";
import { controlHolder } from "../src/core/subagents/holder.ts";
import { openSubagents } from "../src/core/subagents/subagents.ts";
import { ThreadId, TurnId } from "../src/core/primitives/ids.ts";
import {
  ANCESTORS_CAP,
  callerOrigin,
  legacyOrigin,
  type Origin,
} from "../src/core/thread-store/origin.ts";
import { Refusal } from "../src/core/primitives/result.ts";
import { readRecord, threadPath } from "../src/core/thread-store/store.ts";
import { loadPointers } from "../src/device/pointers.ts";
import { ops } from "../src/ops/index.ts";
import { ok, quiet, quietAll, testEnv } from "./support/client.ts";
import { makeReach } from "./support/reach.ts";
import { makeRig, type Rig } from "./support/rig.ts";

const FAKE_ECHO = join(import.meta.dir, "support", "fake-echo.ts");
const FAKE_OMO = join(import.meta.dir, "support", "fake-omo-compatible.ts");
const MACHINE = "build-box";

let rig: Rig;
let clients: Harness[];

beforeEach(() => {
  rig = makeRig();
  clients = [];
});

afterEach(async () => {
  rig.release();
  await Promise.all(clients.map(quietAll));
  rig.dispose();
});

const clientWith = (extra: Record<string, string> = {}, bins: Record<string, string> = {}) => {
  const env = { ...testEnv(rig), FAP_DRIVERS_MACHINE: MACHINE, ...extra };
  const client = connect({ env, home: rig.base, bins });
  clients.push(client);
  return client;
};

const settingsWith = (extra: Record<string, string>) =>
  resolveSettings({ env: { ...testEnv(rig), FAP_DRIVERS_MACHINE: MACHINE, ...extra } });

const recordOf = async (state: string, thread: string) =>
  readRecord(threadPath(state, ThreadId(thread)));

const stateDir = () => join(rig.base, "state");

const parentWith = async (origin: Origin): Promise<string> => {
  const dir = await rig.thread({ mode: "print" });
  const file = join(dir, "thread.json");
  const record: unknown = JSON.parse(readFileSync(file, "utf8"));
  writeFileSync(file, JSON.stringify({ ...Object(record), origin }));
  return dir.split("/").at(-1) ?? "";
};

// A harness binary that writes the thread identity it was handed, then runs the real fake.
const identityProbe = (fake: string): { readonly bin: string; readonly seen: () => string } => {
  const seen = join(rig.base, "identity.txt");
  const bin = join(rig.base, "identity-probe.sh");
  writeFileSync(
    bin,
    `#!/bin/sh\nprintf '%s %s\\n' "$FAP_DRIVERS_THREAD" "$FAP_DRIVERS_MACHINE" >> '${seen}'\nexec '${fake}' "$@"\n`,
  );
  chmodSync(bin, 0o755);
  // The last launch is the turn's; an earlier one (the default model's probe) runs outside a thread.
  return { bin, seen: () => readFileSync(seen, "utf8").trim().split("\n").at(-1) ?? "" };
};

test("a caller inside a harness thread is that thread, its chain extended by it", async () => {
  const parent = await parentWith({
    by: { kind: "omo_session", id: "session:s1", machine: MACHINE },
    parent: "session:s1",
    root: "session:s1",
    ancestors: ["session:s1"],
    truncated: false,
    via: "local",
    recorded_at: "2026-11-24T00:00:00.000Z",
  });

  const origin = await callerOrigin(
    settingsWith({ FAP_DRIVERS_THREAD: parent, PI_SESSION_ID: "ignored" }),
    { via: "local" },
  );

  const node = `${MACHINE}/${parent}`;
  expect(origin).toMatchObject({
    by: { kind: "harness_thread", id: node, machine: MACHINE, harness: "echo" },
    parent: node,
    root: "session:s1",
    ancestors: ["session:s1", node],
    truncated: false,
  });
});

test("a harness thread this state folder does not hold starts the chain at itself", async () => {
  const thread = "01900000-0000-7000-8000-000000000001";

  const origin = await callerOrigin(settingsWith({ FAP_DRIVERS_THREAD: thread }), { via: "ssh" });

  const node = `${MACHINE}/${thread}`;
  expect(origin).toMatchObject({ parent: node, root: node, ancestors: [node], via: "ssh" });
  expect(origin.by).toEqual({ kind: "harness_thread", id: node, machine: MACHINE });
});

test("without a harness thread the omo session, then the terminal, then the process creates", async () => {
  const session = await callerOrigin(
    settingsWith({ PI_SESSION_ID: "s9", PI_SESSION_FILE: "/s9.jsonl", HC_TERMINAL_ID: "t1" }),
    { via: "local" },
  );
  const terminal = await callerOrigin(settingsWith({ HC_TERMINAL_ID: "t1" }), { via: "local" });
  const plain = await callerOrigin(settingsWith({}), { via: "local" });

  expect(session).toMatchObject({
    by: { kind: "omo_session", id: "session:s9", session_file: "/s9.jsonl" },
    parent: "session:s9",
    root: "session:s9",
    ancestors: ["session:s9"],
  });
  expect(terminal).toMatchObject({
    by: { kind: "terminal", id: `terminal:t1@${MACHINE}` },
    parent: `terminal:t1@${MACHINE}`,
  });
  expect(plain.by).toMatchObject({
    kind: "process",
    id: `process:${process.ppid}@${MACHINE}`,
    pid: process.pid,
    ppid: process.ppid,
  });
  expect(plain).not.toHaveProperty("parent");
  expect(plain.ancestors).toEqual([]);
});

test("a chain past the cap keeps the newest ancestors and says it was cut", async () => {
  const long = Array.from({ length: ANCESTORS_CAP }, (_, index) => `${MACHINE}/a${index}`);
  const parent = await parentWith({
    by: { kind: "harness_thread", id: long.at(-1) ?? "", machine: MACHINE },
    parent: long.at(-1) ?? "",
    root: "session:top",
    ancestors: long,
    truncated: false,
    via: "local",
    recorded_at: "2026-11-24T00:00:00.000Z",
  });

  const origin = await callerOrigin(settingsWith({ FAP_DRIVERS_THREAD: parent }), {
    via: "local",
  });

  expect(origin.ancestors).toHaveLength(ANCESTORS_CAP);
  expect(origin.ancestors[0]).toBe(`${MACHINE}/a1`);
  expect(origin.ancestors.at(-1)).toBe(`${MACHINE}/${parent}`);
  expect(origin.truncated).toBe(true);
  expect(origin.root).toBe("session:top");
});

test("a record written before origins loads, and its derived origin is legacy", async () => {
  const dir = await rig.thread({ mode: "print" });
  const file = join(dir, "thread.json");
  const plain: unknown = JSON.parse(readFileSync(file, "utf8"));
  writeFileSync(file, JSON.stringify({ ...Object(plain), parent_thread: "old-session" }));

  const record = await recordOf(stateDir(), dir.split("/").at(-1) ?? "");

  expect(record?.origin).toBeUndefined();
  expect(record && legacyOrigin(record, MACHINE)).toMatchObject({
    by: { kind: "legacy", id: "session:old-session" },
    parent: "session:old-session",
    root: "session:old-session",
    ancestors: ["session:old-session"],
  });
});

test("a create records its origin once and no later change touches it", async () => {
  const client = clientWith({ PI_SESSION_ID: "caller-1" });
  const { thread } = ok(await client.thread_create({ harness: "echo", name: "kept" })).thread;
  const first = JSON.stringify((await recordOf(stateDir(), thread))?.origin);

  ok(await client.thread_rename({ thread, name: "renamed" }));
  ok(await client.thread_set_model({ thread, model: "m2" }));
  ok(await client.thread_set_reasoning({ thread, level: "high" }));
  ok(await client.thread_close({ thread }));

  const after = await recordOf(stateDir(), thread);
  expect(JSON.parse(first)).toMatchObject({
    by: { kind: "omo_session", id: "session:caller-1", machine: MACHINE },
    via: "local",
  });
  expect(JSON.stringify(after?.origin)).toBe(first);
  expect(after?.name).toBe("renamed");
});

test("a root thread's root is its own node id", async () => {
  const client = clientWith();
  const { thread } = ok(await client.thread_create({ harness: "echo" })).thread;

  const origin = (await recordOf(stateDir(), thread))?.origin;

  expect(origin?.by.kind).toBe("process");
  expect(origin?.root).toBe(`${MACHINE}/${thread}`);
});

test("an origin that is not one is refused as invalid_arguments", () => {
  const refused = (): unknown => ops.thread_create.parse({ harness: "echo", origin: { by: 1 } });

  expect(refused).toThrow(Refusal);
  try {
    refused();
  } catch (error) {
    expect(error instanceof Refusal && error.body.code).toBe("invalid_arguments");
  }
});

test("every child is told its thread and machine", async () => {
  const probe = identityProbe(FAKE_ECHO);
  const client = clientWith({}, { echo: probe.bin });

  const { thread } = ok(await client.thread_create({ harness: "echo", prompt: "go" })).thread;
  await quiet(client, thread);

  expect(probe.seen()).toBe(`${thread} ${MACHINE}`);
});

test("an omo-compatible child keeps its identity after the PI_, SENPI_ and OMO_ scrub", async () => {
  const probe = identityProbe(FAKE_OMO);
  rig.set("OMO_PROBE", "1");
  const client = clientWith({}, { "omo-compatible": probe.bin });

  const { thread } = ok(
    await client.thread_create({ harness: "omo-compatible", prompt: "go" }),
  ).thread;
  await quiet(client, thread);
  const read = ok(await client.thread_read({ thread }));

  expect(read.turn).toMatchObject({ status: "success" });
  expect(probe.seen()).toBe(`${thread} ${MACHINE}`);
});

test("a device create carries the caller's origin, recorded by the device", async () => {
  const reach = makeReach(rig, "ssh");
  const caller = reach.client({ PI_SESSION_ID: "caller-9", FAP_DRIVERS_MACHINE: MACHINE });
  clients.push(caller, reach.there);

  const created = ok(await caller.device("far-box").thread_create({ harness: "echo" }));
  const far = join(reach.far, ".local", "state", "fap-drivers");
  const origin = (await recordOf(far, created.thread.thread))?.origin;

  expect(origin).toMatchObject({
    by: { kind: "omo_session", id: "session:caller-9", machine: MACHINE },
    parent: "session:caller-9",
    via: "ssh",
  });
});

test("a keyed device create whose answer was lost recovers its recorded origin without another create", async () => {
  const reach = makeReach(rig, "ssh");
  const lost = join(rig.base, "lost");
  const writes = join(rig.base, "create-dispatches");
  const ssh = join(rig.base, "reach-bin", "ssh");
  // The first create runs on the device, then the link drops before its answer comes back.
  const PATH = reach.program(
    "ssh",
    `case "$*" in *thread_create*) echo create >>'${writes}'; if [ ! -e '${lost}' ]; then : > '${lost}'; '${ssh}' "$@" >/dev/null 2>&1; exit 255; fi;; esac\nexec '${ssh}' "$@"`,
  );
  const caller = reach.client({ PATH, PI_SESSION_ID: "caller-7", FAP_DRIVERS_MACHINE: MACHINE });
  clients.push(caller, reach.there);
  const params = { harness: "echo", name: "keyed", idempotency_key: "key-1" };

  const first = await caller.device("far-box").thread_create(params);
  const second = ok(await caller.device("far-box").thread_create(params));

  const pointer = (await loadPointers(stateDir())).find((each) => each.idempotency_key === "key-1");
  const far = join(reach.far, ".local", "state", "fap-drivers");
  const recorded = (await recordOf(far, second.thread.thread))?.origin;
  expect(first.kind).toBe("error");
  expect(pointer?.thread).toBe(second.thread.thread);
  expect((await Bun.file(writes).text()).trim().split("\n")).toEqual(["create"]);
  expect(recorded).toEqual(pointer?.origin);
  expect(recorded?.by).toMatchObject({ kind: "omo_session", id: "session:caller-7" });
  expect(ok(await reach.there.thread_list({ all_scope: true })).threads).toHaveLength(1);
});

for (const [length, truncated, expected] of [
  [ANCESTORS_CAP - 1, false, false],
  [ANCESTORS_CAP, false, true],
  [2, true, true],
] as const) {
  test(`thread and subagent extend ${length} ancestors (truncated=${truncated})`, async () => {
    const ancestors = Array.from({ length }, (_, index) => `${MACHINE}/a${index}`);
    const id = `${MACHINE}/a${length - 1}`;
    const parent = await parentWith({
      by: { kind: "harness_thread", id, machine: MACHINE },
      parent: id,
      root: `${MACHINE}/a0`,
      ancestors,
      truncated,
      via: "local",
      recorded_at: "2026-11-24T00:00:00.000Z",
    });
    const record = await recordOf(stateDir(), parent);
    if (!record) throw new Error("missing parent");
    const children = openSubagents(record, threadPath(stateDir(), record.thread), MACHINE);
    const child = children.row(
      { kind: "subagent", thread: "worker", state: "idle" },
      TurnId("t0001"),
    );
    if (!child) throw new Error("missing child");
    const node = `${MACHINE}/${parent}`;
    const extension = {
      root: `${MACHINE}/a0`,
      parent: node,
      ancestors: [...ancestors, node].slice(-ANCESTORS_CAP),
      truncated: expected,
    };
    expect((await recordOf(stateDir(), child.thread))?.origin).toMatchObject(extension);
    const caller = await callerOrigin(settingsWith({ FAP_DRIVERS_THREAD: parent }), { via: "hc" });
    expect(caller).toMatchObject({ ...extension, via: "hc" });
  });
}

test("a cyclic or missing subagent parent cannot receive controls", async () => {
  const dir = await rig.thread({ mode: "print" });
  const record = await readRecord(dir);
  if (!record) throw new Error("missing record");
  for (const parent_thread of [record.thread, "01900000-0000-7000-8000-000000000009"]) {
    const subagent = { parent_thread, parent_turn_id: "t0001", native_id: "leaf" };
    expect(
      await controlHolder(stateDir(), { ...record, subagent }, TurnId("t0001")),
    ).toBeUndefined();
  }
});
