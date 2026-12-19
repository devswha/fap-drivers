import { expect, test } from "bun:test";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const scripts = resolve(import.meta.dir, "..");

test.each([
  'import { Refusal } from "../core/result.ts"; export { Refusal };',
  'import type { Result } from "../core/result.ts"; export type R = Result;',
  'export const load = () => import("../core/result.ts");',
  'export { Refusal } from "../core/result.ts";',
  'export * from "../core/result.ts";',
  'import { clientOf } from "../connect.ts"; export { clientOf };',
])("oxlint reports one forbidden face import for %s", async (source) => {
  const cwd = mkdtempSync(join(tmpdir(), "face-lint-"));
  try {
    for (const path of ["lint", ".oxlintrc.json", "package.json"]) {
      cpSync(join(scripts, path), join(cwd, path), { recursive: true });
    }
    const face = "src/faces/probe.ts";
    await Bun.write(join(cwd, face), source);
    const { exitCode, stdout } = Bun.spawnSync(
      [join(scripts, "node_modules/.bin/oxlint"), "-f", "json", face],
      { cwd, env: process.env },
    );
    expect(exitCode).toBe(1);
    const result: unknown = JSON.parse(stdout.toString());
    expect(result).toMatchObject({
      diagnostics: [{ code: "programming(faces-import-sdk-only)", filename: face }],
    });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
