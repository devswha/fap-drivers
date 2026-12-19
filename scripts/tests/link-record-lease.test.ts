import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { connect } from "../sdk.ts";
import { holders } from "../src/core/process/writer-ledger.ts";
import { chooseRoute, recordOf } from "../src/link/record.ts";
import { gateCall } from "./support/call-gate.ts";
import { testEnv } from "./support/client.ts";
import { makeRig, type Rig } from "./support/rig.ts";

// A hello is recorded from the record as it stands under the lease the write takes (link/record.ts
// `learn`), so what another writer records while learn holds that lease, before learn has read,
// is kept. learn runs in a process of its own, held by pause-at.ts where its operation's callback
// starts: it holds its lease on the device and has read nothing yet. This process is the other
// writer, in an operation of its own with a lease of its own beside learn's: a lease registers its
// writer and waits for none (core/process/writer-ledger.ts enrol). An update reads and writes the record
// holding its lock, so a writer that comes while an update (a hello's, or an install's drop of the
// volatile half) holds the record between its read and its write waits for that write and goes on
// top of it. No module of this process is mocked.

let rig: Rig;
beforeEach(() => {
  rig = makeRig();
});
afterEach(() => {
  rig.dispose();
});

const AT = "2026-11-29T00:00:00.000Z";
const HELLO = {
  link: 1,
  ops: ["thread_list"],
  access: "full",
  preset_ceiling: "full-access",
  host_id: "6f1d2c3b-4a5e-4f60-8a7b-9c0d1e2f3a4b",
} as const;

test("a route another writer records while a hello holds its lease and has read nothing is kept", async () => {
  const { settings } = connect({ env: testEnv(rig), home: rig.base });
  const learning = await gateCall(
    rig,
    "receipts/operation.ts:withOperation",
    "learn",
    { device: "box", hello: HELLO, at: AT },
    { PAUSE_INSIDE: "1" },
  );
  const atPause = async () => {
    const pids = holders(join(settings.stateDir, "links", "box")).map((row) => row.pid);
    const before = await recordOf(settings.stateDir, "box");
    await chooseRoute(settings, "box", { kind: "pipe", via: "ssh" }, () => Date.parse(AT));
    return { pids, before };
  };

  let seen: Awaited<ReturnType<typeof atPause>>;
  let learned: Awaited<typeof learning.done>;
  try {
    seen = await atPause();
  } finally {
    await learning.release().catch(() => undefined);
    if (learning.proc.exitCode === null && learning.proc.signalCode === null) {
      learning.proc.kill("SIGKILL");
    }
    learned = await learning.done;
  }

  expect({ ...seen, code: learned.code, record: await recordOf(settings.stateDir, "box") }).toEqual(
    {
      pids: [learning.proc.pid],
      before: undefined,
      code: 0,
      record: {
        host_id: HELLO.host_id,
        ops: [...HELLO.ops],
        access: HELLO.access,
        preset_ceiling: HELLO.preset_ceiling,
        checked_at: AT,
        route: { kind: "pipe", via: "ssh", at: AT },
      },
    },
  );
});

const ROUTE = { kind: "pipe", via: "ssh" } as const;

// An update of box's record in a process of its own, held right after it read the record, and the
// process that holds the record's lock at that moment (none: ""). This process then records a
// route, and the update is let go.
const routeBeside = async (op: string, params: object) => {
  const { settings } = connect({ env: testEnv(rig), home: rig.base });
  const update = await gateCall(rig, "disk/files.ts:readJson", op, params, {
    PAUSE_AFTER: "1",
    PAUSE_MATCH: join("links", "box.json"),
  });
  try {
    const lock = Bun.file(join(settings.stateDir, "links", "box.json.lock", "pid"));
    const holder = (await lock.exists()) ? (await lock.text()).split("\n")[0] : "";
    const choosing = chooseRoute(settings, "box", ROUTE, () => Date.parse(AT));
    const [updated] = await Promise.all([update.release(), choosing]);
    return {
      holder: holder === String(update.proc.pid) ? "update" : holder,
      code: updated.code,
      record: await recordOf(settings.stateDir, "box"),
    };
  } finally {
    if (update.proc.exitCode === null && update.proc.signalCode === null) {
      update.proc.kill("SIGKILL");
      await update.done.catch(() => undefined);
    }
  }
};

test("a route another writer records while a hello holds the record between its read and its write is kept", async () => {
  const seen = await routeBeside("learn", { device: "box", hello: HELLO, at: AT });

  expect(seen).toEqual({
    holder: "update",
    code: 0,
    record: {
      host_id: HELLO.host_id,
      ops: [...HELLO.ops],
      access: HELLO.access,
      preset_ceiling: HELLO.preset_ceiling,
      checked_at: AT,
      route: { ...ROUTE, at: AT },
    },
  });
});

test("a route another writer records while an install's drop holds the record between its read and its write is kept", async () => {
  const links = join(rig.base, "state", "links");
  await mkdir(links, { recursive: true });
  await Bun.write(join(links, "box.json"), JSON.stringify({ legacy: true, checked_at: AT }));

  const seen = await routeBeside("dropVolatile", { device: "box" });

  expect(seen).toEqual({ holder: "update", code: 0, record: { route: { ...ROUTE, at: AT } } });
});
