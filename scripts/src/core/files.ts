import { existsSync, watch } from "node:fs";
import { link, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { storedJson, type RecordFormat } from "./publication.ts";

export type Json = Readonly<Record<string, unknown>>;

export class CorruptStateError extends Error {
  readonly path: string;

  constructor(path: string, problem: string) {
    super(`${path} ${problem}`);
    this.name = "CorruptStateError";
    this.path = path;
  }
}

export const isRecord = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const asText = (value: unknown): string | undefined =>
  typeof value === "string" ? value : undefined;

export const asNumber = (value: unknown): number | undefined =>
  typeof value === "number" ? value : undefined;

export const asTexts = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];

export const hasCode = (error: unknown, code: string): boolean =>
  isRecord(error) && error["code"] === code;

// What the system raises for a call it could not make (a spawn out of descriptors or processes,
// a missing program): it names the call, which an error of this code's own never does.
export const isSystemError = (error: unknown): error is Error =>
  error instanceof Error && isRecord(error) && typeof error["syscall"] === "string";

export const now = (): string => new Date().toISOString();

export const readJson = async (path: string): Promise<Json | undefined> => {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    if (hasCode(error, "ENOENT")) return undefined;
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    if (error instanceof SyntaxError) throw new CorruptStateError(path, "is not valid JSON");
    throw error;
  }
  if (!isRecord(parsed)) throw new CorruptStateError(path, "does not hold a JSON object");
  return parsed;
};

const draftOf = (path: string): string => `${path}.${process.pid}.${Bun.randomUUIDv7()}.tmp`;

// Written under a draft name and renamed, so a reader never sees a half-written file. The folder
// must already exist: a write never creates one, so a late writer (a runner releasing its lock
// after its thread was removed) fails with ENOENT instead of bringing a removed thread back.
// Folders are made where the layout is made (create, reserveSlot, the index and pointer stores).
export const writeJson = async (
  path: string,
  value: unknown,
  format?: RecordFormat,
): Promise<void> => {
  const draft = draftOf(path);
  await writeFile(draft, storedJson(path, value, format));
  await rename(draft, path);
};

// A hard link fails when the name exists, which makes "first writer wins" atomic and still
// leaves the winner's full content in place from the first moment the name is visible.
export const createExclusive = async (path: string, value: unknown): Promise<boolean> => {
  const draft = draftOf(path);
  await writeFile(draft, storedJson(path, value));
  try {
    await link(draft, path);
    return true;
  } catch (error) {
    if (hasCode(error, "EEXIST")) return false;
    throw error;
  } finally {
    await rm(draft, { force: true });
  }
};

export const waitForFile = (path: string, ms: number): Promise<boolean> => {
  if (existsSync(path)) return Promise.resolve(true);
  const parent = dirname(path);
  if (!existsSync(parent)) {
    const deadline = Date.now() + ms;
    return waitForFile(parent, ms).then((found) =>
      found ? waitForFile(path, Math.max(0, deadline - Date.now())) : false,
    );
  }
  return new Promise<boolean>((resolve, reject) => {
    const watcher = watch(parent);
    const timer = setTimeout(() => {
      finish(existsSync(path));
    }, ms);
    function finish(found: boolean): void {
      clearTimeout(timer);
      watcher.close();
      resolve(found);
    }
    watcher.on("change", () => {
      if (existsSync(path)) finish(true);
    });
    watcher.on("error", (error) => {
      clearTimeout(timer);
      watcher.close();
      reject(error);
    });
    if (existsSync(path)) finish(true);
  });
};
