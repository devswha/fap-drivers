import { copyFile, mkdir, readdir, readFile, rm, rmdir, stat, writeFile } from "node:fs/promises";
import { basename, join, relative, resolve } from "node:path";
import { hasCode, isRecord } from "../core/disk/files.ts";
import { Refusal } from "../core/primitives/result.ts";

/** One file kept before its folder may go: where it was, where its copy is, and the copy's hash. */
export type Kept = { readonly path: string; readonly kept: string; readonly sha256: string };

export const RECEIPT = "receipt.json";

const sha256 = async (path: string): Promise<string> =>
  new Bun.CryptoHasher("sha256").update(await readFile(path)).digest("hex");

const filesUnder = async (dir: string): Promise<string[]> => {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name));
};

const dirsUnder = async (dir: string): Promise<string[]> => {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  return entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => join(entry.parentPath, entry.name));
};

/** Whether `path` is `dir` or lies under it. */
const within = (path: string, dir: string): boolean => {
  const rel = relative(dir, path);
  return rel === "" || (!rel.startsWith("..") && !rel.startsWith("/"));
};

const missing = (what: string, path: string) =>
  new Refusal("not_found", `${what} ${path} does not exist.`, { details: { path } });

// What a missing or wrong-kind path is to the caller: a refusal naming it, never a raw fs error.
const kindOf = async (path: string): Promise<"file" | "dir" | undefined> => {
  try {
    return (await stat(path)).isDirectory() ? "dir" : "file";
  } catch (error) {
    if (hasCode(error, "ENOENT") || hasCode(error, "ENOTDIR")) return undefined;
    throw error;
  }
};

/**
 * Copies each of `paths` (a folder: every file under it) into `dest`, hashes each copy, and writes
 * the receipt `dest/receipt.json`. Copies are named by their order, so two files of one name
 * never overwrite each other.
 */
export const keepEvidence = async (paths: readonly string[], dest: string) => {
  const target = resolve(dest);
  const sources: string[] = [];
  for (const given of paths) {
    const path = resolve(given);
    const kind = await kindOf(path);
    if (kind === undefined) throw missing("The path", path);
    if (within(target, path) || within(path, target))
      throw new Refusal("invalid_arguments", `dest ${target} and ${path} overlap.`, {
        next_action: "Keep into a folder outside every folder you keep.",
        details: { reason: "dest_inside_run", path },
      });
    sources.push(...(kind === "dir" ? await filesUnder(path) : [path]));
  }
  await mkdir(target, { recursive: true });
  const kept: Kept[] = [];
  for (const [index, path] of sources.entries()) {
    const copy = join(target, `${String(index).padStart(4, "0")}-${basename(path)}`);
    await copyFile(path, copy);
    kept.push({ path, kept: copy, sha256: await sha256(copy) });
  }
  const receipt = join(target, RECEIPT);
  await writeFile(receipt, `${JSON.stringify({ kept }, null, 2)}\n`);
  return { receipt, kept };
};

const isKept = (value: unknown): value is Kept =>
  isRecord(value) &&
  typeof value["path"] === "string" &&
  typeof value["kept"] === "string" &&
  typeof value["sha256"] === "string";

const readReceipt = async (path: string): Promise<readonly Kept[]> => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    if (hasCode(error, "ENOENT") || error instanceof SyntaxError) return [];
    if (hasCode(error, "EISDIR"))
      throw new Refusal("invalid_arguments", `receipt ${path} is a folder, not a receipt file.`, {
        details: { path },
      });
    throw error;
  }
  const rows = isRecord(parsed) ? parsed["kept"] : undefined;
  return Array.isArray(rows) ? rows.filter(isKept) : [];
};

// A row counts only while its copy lies outside the run folder (so it is not the file itself and
// is not removed with it) and still has the hash it was kept with.
const holds = async (row: Kept, root: string): Promise<boolean> => {
  if (within(resolve(row.kept), root)) return false;
  try {
    return (await sha256(row.kept)) === row.sha256;
  } catch (error) {
    if (hasCode(error, "ENOENT") || hasCode(error, "EISDIR")) return false;
    throw error;
  }
};

const noReceipt = (root: string, files: readonly string[]) =>
  new Refusal("unsupported", `${files.length} file(s) under ${root} have no receipt.`, {
    next_action: "Keep them with lane_keep first, then clean with the receipt it wrote.",
    details: { reason: "no_receipt", files: [...files] },
  });

/**
 * Removes `dir` only when every file under it is in the receipt with a copy outside it that still
 * hashes as kept; otherwise refuses `no_receipt` naming the files, and nothing is removed. Only
 * the files it checked are removed, then the folders, emptiest first and never recursively, so a
 * file written after the check stops the removal with `no_receipt` and is left in place.
 */
export const cleanRun = async (
  dir: string,
  receipt: string,
  // Runs between the check and the removal; a test writes a late file here.
  afterCheck: () => Promise<void> = async () => undefined,
) => {
  const root = resolve(dir);
  if ((await kindOf(root)) !== "dir") throw missing("The run folder", root);
  const rows = await readReceipt(resolve(receipt));
  const files = await filesUnder(root);
  const unkept: string[] = [];
  for (const file of files) {
    const row = rows.find((each) => each.path === file);
    if (row === undefined || !(await holds(row, root))) unkept.push(file);
  }
  if (unkept.length > 0) throw noReceipt(root, unkept);
  await afterCheck();
  for (const file of files) await rm(file, { force: true });
  const dirs = (await dirsUnder(root)).sort((a, b) => b.length - a.length);
  try {
    for (const each of [...dirs, root]) await rmdir(each);
  } catch (error) {
    if (!hasCode(error, "ENOTEMPTY") && !hasCode(error, "EEXIST")) throw error;
    throw noReceipt(root, await filesUnder(root));
  }
  return { removed: root, files: files.length };
};
