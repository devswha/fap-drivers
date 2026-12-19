import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { holders } from "../src/core/process/writer-ledger.ts";
import { gateCall, startCall } from "./support/call-gate.ts";
import { testEnv } from "./support/client.ts";
import { noProcfs } from "./support/ps-gate.ts";
import { makeRig, type Rig } from "./support/rig.ts";

// A writer's recorded start can only be compared with a start of its own form, read the same way.
// When the reader cannot do that (no process table to read a kernel start from; a local-time
// start recorded by an earlier version, read after the machine's zone changed), the live writer
// is unknown to it and keeps what it holds: retired as gone, its rename would land after the
// reader's idle answer, which the post-idle detector (rig `detect`) reports.

const zoned = (base: string): Record<string, string> => {
  const bin = join(base, "zoned-ps");
  mkdirSync(bin, { recursive: true });
  const script = [
    "#!/bin/sh",
    'for real in /bin/ps /usr/bin/ps; do [ -x "$real" ] && break; done',
    '[ -n "$TZ" ] || TZ=KST-9',
    "export TZ",
    'exec "$real" "$@"',
  ].join("\n");
  writeFileSync(join(bin, "ps"), `${script}\n`);
  chmodSync(join(bin, "ps"), 0o755);
  return { PATH: `${bin}:${process.env["PATH"] ?? ""}` };
};

// An earlier version's record of the writer: `ps`'s local start, taken while the zone was UTC.
const recordLegacy = (dir: string): void => {
  const [writer] = holders(dir);
  if (writer === undefined) throw new Error("the rename holds no lease");
  const ps = Bun.spawnSync(["ps", "-o", "lstart=", "-p", String(writer.pid)], {
    env: { PATH: process.env["PATH"] ?? "/bin:/usr/bin", TZ: "UTC0", LC_ALL: "C" },
  });
  const db = new Database(join(dirname(dirname(dir)), "writers.sqlite"));
  try {
    db.query("UPDATE holders SET start=? WHERE token=?").run(
      ps.stdout.toString().trim(),
      writer.token,
    );
  } finally {
    db.close();
  }
};

const renameUnderReader = async (rig: Rig, reader: Record<string, string>, legacy: boolean) => {
  const dir = await rig.thread({ mode: "print" });
  const thread = basename(dir);
  const rename = await gateCall(rig, "thread-store/store.ts:saveRecord", "thread_rename", {
    thread,
    name: "after-idle",
  });
  if (legacy) recordLegacy(dir);
  await startCall(rig, "poll", { thread }, { ...testEnv(rig), ...reader }).done;
  return rename.release();
};

test("a reader without the process table never retires a writer recorded from it", async () => {
  const rig = makeRig({ detect: true });
  try {
    const done = await renameUnderReader(rig, noProcfs(rig.base), false);
    expect(done.code, done.err).toBe(0);
  } finally {
    rig.dispose();
  }
}, 30_000);

test("a writer recorded in local time stays live to a reader in another zone", async () => {
  const rig = makeRig({ detect: true });
  try {
    const done = await renameUnderReader(rig, { ...noProcfs(rig.base), ...zoned(rig.base) }, true);
    expect(done.code, done.err).toBe(0);
  } finally {
    rig.dispose();
  }
}, 30_000);
