import { statSync } from "node:fs";
import { join } from "node:path";
import type { CheckSpec } from "./check-spec.ts";

// What a check's receipt hashes. A file is read as it is on disk, so an edit nobody committed
// changes the hash as much as a commit does. A pattern that names a folder takes every file under
// it; any other pattern is a glob, which matches no dot file unless it names one; a plain path
// that matches nothing is kept as missing, so creating it later changes the hash.

const sha = (data: string | Uint8Array): string =>
  new Bun.CryptoHasher("sha256").update(data).digest("hex");

const hasMagic = (pattern: string): boolean => /[*?[\]{}]/.test(pattern);

const kindOf = (path: string) => statSync(path, { throwIfNoEntry: false });

const scan = (cwd: string, glob: string): Promise<string[]> =>
  Array.fromAsync(new Bun.Glob(glob).scan({ cwd, onlyFiles: true }));

const pathsOf = async (cwd: string, pattern: string): Promise<readonly string[]> => {
  if (kindOf(join(cwd, pattern))?.isDirectory() === true)
    return (await scan(join(cwd, pattern), "**/*")).map((path) => join(pattern, path));
  if (hasMagic(pattern)) return scan(cwd, pattern);
  return [pattern];
};

const fileHash = async (path: string): Promise<string | null> => {
  const file = Bun.file(path);
  return (await file.exists()) ? sha(await file.bytes()) : null;
};

/** One hash of every file the patterns name against `cwd`, each with its path and content. */
export const filesHash = async (cwd: string, patterns: readonly string[]): Promise<string> => {
  const paths = [...new Set((await Promise.all(patterns.map((p) => pathsOf(cwd, p)))).flat())];
  paths.sort();
  const files = await Promise.all(
    paths.map(async (path) => [path, await fileHash(join(cwd, path))] as const),
  );
  return sha(JSON.stringify(files));
};

/** The definition and the content of its inputs: equal hashes mean an equal question. */
export const inputHash = async (spec: CheckSpec, cwd: string): Promise<string> =>
  sha(
    JSON.stringify({
      definition: [spec.id, spec.command, cwd, spec.inputs ?? [], spec.artifacts ?? []],
      timeout_ms: spec.timeout_ms ?? null,
      inputs: await filesHash(cwd, spec.inputs ?? []),
    }),
  );

export const outputHash = (stdout: string, stderr: string): string =>
  sha(JSON.stringify([stdout, stderr]));
