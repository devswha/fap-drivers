import { afterEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Refusal } from "../core/primitives/result.ts";
import { cleanRun, keepEvidence } from "./evidence.ts";

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const scratch = async () => {
  const base = await mkdtemp(join(tmpdir(), "lane-evidence-"));
  dirs.push(base);
  const run = join(base, "run");
  await mkdir(join(run, "logs"), { recursive: true });
  await writeFile(join(run, "out.txt"), "verdict: pass\n");
  await writeFile(join(run, "logs", "out.txt"), "second file, same name\n");
  return { run, dest: join(base, "kept"), empty: join(base, "empty.json") };
};

const refusalOf = async (run: () => Promise<unknown>) => {
  try {
    await run();
  } catch (error) {
    if (error instanceof Refusal) return error.body;
    throw error;
  }
  return undefined;
};

test("keep copies every file with its hash; clean with that receipt removes the run folder", async () => {
  const { run, dest } = await scratch();
  const { receipt, kept } = await keepEvidence([run], dest);

  expect(kept).toHaveLength(2);
  expect(kept.every((row) => /^[0-9a-f]{64}$/.test(row.sha256) && existsSync(row.kept))).toBe(true);
  expect(new Set(kept.map((row) => row.kept)).size).toBe(2);
  expect(await cleanRun(run, receipt)).toEqual({ removed: run, files: 2 });
  expect(existsSync(run)).toBe(false);
});

test("no receipt, no delete: an empty receipt is refused by file and the folder stays", async () => {
  const { run, empty } = await scratch();
  await writeFile(empty, '{"kept":[]}\n');

  const refused = await refusalOf(() => cleanRun(run, empty));

  expect(refused).toMatchObject({ code: "unsupported", details: { reason: "no_receipt" } });
  expect(refused?.details?.["files"]).toHaveLength(2);
  expect(existsSync(join(run, "out.txt"))).toBe(true);
});

test("a file added after keep, or a kept copy changed since, has no receipt", async () => {
  const { run, dest } = await scratch();
  const { receipt, kept } = await keepEvidence([run], dest);
  await writeFile(join(run, "late.txt"), "written after keep\n");
  expect(await refusalOf(() => cleanRun(run, receipt))).toMatchObject({
    details: { reason: "no_receipt", files: [join(run, "late.txt")] },
  });

  await rm(join(run, "late.txt"));
  await writeFile(kept[0]?.kept ?? "", "tampered\n");
  expect(await refusalOf(() => cleanRun(run, receipt))).toMatchObject({
    details: { reason: "no_receipt", files: [kept[0]?.path] },
  });
  expect(existsSync(run)).toBe(true);
});

const receiptOf = async (base: string, rows: readonly object[]) => {
  const path = join(base, "forged.json");
  await writeFile(path, JSON.stringify({ kept: rows }));
  return path;
};

const hashOf = async (path: string) =>
  new Bun.CryptoHasher("sha256").update(await readFile(path)).digest("hex");

test("a receipt whose copy is the file itself, or lies inside the run, deletes nothing (QA-HARNESS-3)", async () => {
  const { run } = await scratch();
  const base = join(run, "..");
  const files = [join(run, "out.txt"), join(run, "logs", "out.txt")];
  const self = await receiptOf(
    base,
    await Promise.all(
      files.map(async (path) => ({ path, kept: path, sha256: await hashOf(path) })),
    ),
  );
  expect(await refusalOf(() => cleanRun(run, self))).toMatchObject({
    details: { reason: "no_receipt" },
  });
  expect(existsSync(files[0] ?? "")).toBe(true);

  expect(await refusalOf(() => keepEvidence([run], join(run, "kept")))).toMatchObject({
    code: "invalid_arguments",
    details: { reason: "dest_inside_run" },
  });
});

test("a file written after the check stops the removal and stays (QA-HARNESS-4)", async () => {
  const { run, dest } = await scratch();
  const { receipt } = await keepEvidence([run], dest);
  const late = join(run, "logs", "late.txt");

  const refused = await refusalOf(() =>
    cleanRun(run, receipt, () => writeFile(late, "written mid-clean\n")),
  );

  expect(refused).toMatchObject({ details: { reason: "no_receipt", files: [late] } });
  expect(existsSync(late)).toBe(true);
});

test("a missing run, a missing path to keep, and a folder as receipt are refusals, not fs errors (QA-HARNESS-6)", async () => {
  const { run, dest } = await scratch();
  expect(await refusalOf(() => cleanRun(join(run, "nope"), join(dest, "r.json")))).toMatchObject({
    code: "not_found",
  });
  expect(await refusalOf(() => keepEvidence([join(run, "nope")], dest))).toMatchObject({
    code: "not_found",
  });
  expect(await refusalOf(() => cleanRun(run, join(run, "logs")))).toMatchObject({
    code: "invalid_arguments",
  });
});
