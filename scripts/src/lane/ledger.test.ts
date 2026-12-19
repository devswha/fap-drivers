import { afterEach, expect, test } from "bun:test";
import { appendFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileLedger, type LedgerRow } from "./ledger.ts";

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const row = (at: number): LedgerRow => ({
  op: "lane_send",
  at,
  to: "ed-x",
  task: "9",
  attempt: 1,
  rules: ["report-status@1"],
  delivered: true,
});

test("a file ledger appends rows, reads them back from a time on, and skips a torn line", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lane-ledger-"));
  dirs.push(dir);
  const path = join(dir, "lane", "ledger.jsonl");
  const ledger = fileLedger(path);

  expect(await ledger.since(0)).toEqual([]);
  await ledger.append(row(1));
  await appendFile(path, '{"op":"lane_send","at":');
  await appendFile(path, "\n");
  await ledger.append(row(5));

  expect(await ledger.since(0)).toEqual([row(1), row(5)]);
  expect(await ledger.since(2)).toEqual([row(5)]);
});
