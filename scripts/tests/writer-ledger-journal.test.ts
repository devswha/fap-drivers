import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { enrol, holders, ledgerPath, sequence } from "../src/core/process/writer-ledger.ts";
import { BUN } from "./support/cli-run.ts";
import { makeRig, type Rig } from "./support/rig.ts";
import { readUntil } from "./support/stream.ts";

// A writer killed inside its ledger transaction leaves a hot rollback journal. Every reader opens
// the ledger read-only, and must still read it: the killed writer's change rolled back.

let rig: Rig;

beforeEach(() => {
  rig = makeRig();
});

afterEach(() => {
  rig.dispose();
});

// Spills its uncommitted rows to the database file (a one-page cache), so the journal is hot,
// says so, and waits to be killed.
const KILLED_WRITER = `
import { Database } from "bun:sqlite";
const db = new Database(process.argv.at(-1) ?? "", { readwrite: true });
db.exec("PRAGMA cache_size=1");
db.exec("BEGIN IMMEDIATE");
const insert = db.query("INSERT INTO holders VALUES(?,?,?,?)");
for (let row = 0; row < 500; row += 1) insert.run("threads/x", "killed-" + row, 1, "x".repeat(400));
console.log("SPILLED");
await new Promise(() => undefined);
`;

test("a writer killed inside its transaction leaves a ledger every reader still reads", async () => {
  const dir = join(rig.base, "state", "threads", "t");
  mkdirSync(dir, { recursive: true });
  const held = enrol(dir, "kept");
  const before = sequence(dir);
  const writer = Bun.spawn([BUN, "-e", KILLED_WRITER, ledgerPath(dir)], {
    stdout: "pipe",
    stderr: "inherit",
  });
  await readUntil(writer.stdout, (text) => text.includes("SPILLED"));
  writer.kill("SIGKILL");
  await writer.exited;
  const hot = existsSync(`${ledgerPath(dir)}-journal`);

  const rows = holders(dir);

  expect(hot).toBe(true);
  expect(rows.map((row) => row.token)).toEqual(["kept"]);
  expect(sequence(dir)).toBe(before);
  held.leave();
});
