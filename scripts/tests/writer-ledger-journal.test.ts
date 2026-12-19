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
// says so, and stays alive on the parent pipe. A bare pending promise lets Bun exit with code 13.
const KILLED_WRITER = `
import { Database } from "bun:sqlite";
const db = new Database(process.argv.at(-1) ?? "", { readwrite: true });
db.exec("PRAGMA cache_size=1");
db.exec("BEGIN IMMEDIATE");
const insert = db.query("INSERT INTO holders VALUES(?,?,?,?)");
for (let row = 0; row < 500; row += 1) insert.run("threads/x", "killed-" + row, 1, "x".repeat(400));
console.log("SPILLED");
await Bun.stdin.text();
db.exec("ROLLBACK");
db.close();
`;

const exercise = async (ending: "crash" | "eof") => {
  const dir = join(rig.base, "state", "threads", "t");
  mkdirSync(dir, { recursive: true });
  const held = enrol(dir, "kept");
  const before = sequence(dir);
  const writer = Bun.spawn([BUN, "-e", KILLED_WRITER, ledgerPath(dir)], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "inherit",
  });
  try {
    await readUntil(writer.stdout, (text) => text.includes("SPILLED"));
    if (ending === "crash") {
      writer.kill("SIGKILL");
      await writer.exited;
      expect(writer.signalCode).toBe("SIGKILL");
      expect(existsSync(`${ledgerPath(dir)}-journal`)).toBe(true);
    } else {
      await writer.stdin.end();
      expect(await writer.exited).toBe(0);
      expect(existsSync(`${ledgerPath(dir)}-journal`)).toBe(false);
    }
    expect(holders(dir).map((row) => row.token)).toEqual(["kept"]);
    expect(sequence(dir)).toBe(before);
  } finally {
    writer.kill();
    await writer.exited;
    held.leave();
  }
};

test("a writer killed inside its transaction leaves a ledger every reader still reads", () =>
  exercise("crash"));

test("losing the parent pipe rolls back the fixture without a crash", () => exercise("eof"));
