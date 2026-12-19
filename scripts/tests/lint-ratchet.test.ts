import { expect, test } from "bun:test";
import { cpSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { isRecord } from "../src/core/files.ts";

const scripts = resolve(import.meta.dir, "..");
const FACE = "src/faces/probe.ts";
const RULE = "programming(faces-import-sdk-only)";

// oxlint's exit code for one face whose text is `source`, `<root>` there being the file URL of the
// copy of scripts/ it is linted in, and how many times this rule reported the face. A type
// import() also draws typescript/consistent-type-imports, which forbids the form anywhere.
// `<linked>` is the same copy reached through a symlink, as macOS's temporary folder always is.
const lint = async (source: string) => {
  const cwd = mkdtempSync(join(tmpdir(), "face-lint-"));
  const linked = `${cwd}-linked`;
  symlinkSync(cwd, linked);
  const text = source
    .replace("<linked>", pathToFileURL(linked).href)
    .replace("<root>", pathToFileURL(cwd).href);
  try {
    for (const path of ["lint", ".oxlintrc.json", "package.json"]) {
      cpSync(join(scripts, path), join(cwd, path), { recursive: true });
    }
    await Bun.write(join(cwd, FACE), text);
    const { exitCode, stdout } = Bun.spawnSync(
      [join(scripts, "node_modules/.bin/oxlint"), "-f", "json", FACE],
      { cwd, env: process.env },
    );
    const result: unknown = JSON.parse(stdout.toString());
    const diagnostics = isRecord(result) ? result["diagnostics"] : undefined;
    const reported = (Array.isArray(diagnostics) ? diagnostics : []).filter(
      (each) => isRecord(each) && each["code"] === RULE && each["filename"] === FACE,
    ).length;
    return { exitCode, reported };
  } finally {
    rmSync(linked, { force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
};

test.each([
  'import { Refusal } from "../core/result.ts"; export { Refusal };',
  'import type { Result } from "../core/result.ts"; export type R = Result;',
  'export const load = () => import("../core/result.ts");',
  'export { Refusal } from "../core/result.ts";',
  'export * from "../core/result.ts";',
  'import { clientOf } from "../connect.ts"; export { clientOf };',
  "export const load = () => import(`../core/result.ts`);",
  "export const load = (name: string) => import(`../core/${name}.ts`);",
  'const path = "../../sdk.ts"; export const load = () => import(path);',
  'export const result: unknown = require("../core/result.ts");',
  'export type R = typeof import("../core/result.ts");',
  'export type R = import("../core/result.ts").Result;',
  'import { Refusal } from "<root>/src/core/result.ts"; export { Refusal };',
  'import { Refusal } from "<linked>/src/core/result.ts"; export { Refusal };',
])("oxlint reports one forbidden face import for %s", async (source) => {
  const linted = await lint(source);

  expect(linted).toEqual({ exitCode: 1, reported: 1 });
});

test.each([
  "export const load = () => import(`../../sdk.ts`);",
  'export const sdk: unknown = require("../../sdk.ts");',
  'export type H = typeof import("../../sdk.ts");',
  'import { s } from "../../vendor/surface/index.ts"; export { s };',
])("oxlint lets a face reach the SDK and the vendored library with %s", async (source) => {
  const { reported } = await lint(source);

  expect(reported).toBe(0);
});
