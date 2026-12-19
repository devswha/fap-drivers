import { expect, test } from "bun:test";
import { cpSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { isRecord } from "../src/core/disk/files.ts";

const scripts = resolve(import.meta.dir, "..");
const FACE = "src/faces/probe.ts";
const RULE = "programming(faces-import-sdk-only)";

// Bun lint's exit code for one face whose text is `source`, `<root>` there being the file URL of the
// copy of scripts/ it is linted in, and how many times this rule reported the face. A type
// import() also draws typescript/consistent-type-imports, which forbids the form anywhere.
// `<linked>` is the same copy reached through a symlink, as macOS's temporary folder always is.
const lint = async (source: string, at = FACE, rule = RULE) => {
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
    await Bun.write(join(cwd, at), text);
    const { exitCode, stdout } = Bun.spawnSync(
      [process.execPath, "lint", "--no-script", "-f", "json", at],
      { cwd, env: process.env },
    );
    const result: unknown = JSON.parse(stdout.toString());
    const diagnostics = isRecord(result) ? result["diagnostics"] : undefined;
    if (!Array.isArray(diagnostics)) throw new Error("Missing Bun lint diagnostics");
    const reported = diagnostics.filter(
      (each) => isRecord(each) && each["code"] === rule && each["filename"] === at,
    ).length;
    return { exitCode, reported };
  } finally {
    rmSync(linked, { force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
};

test.each([
  'import { Refusal } from "../core/primitives/result.ts"; export { Refusal };',
  'import type { Result } from "../core/primitives/result.ts"; export type R = Result;',
  'export const load = () => import("../core/primitives/result.ts");',
  'export { Refusal } from "../core/primitives/result.ts";',
  'export * from "../core/primitives/result.ts";',
  'import { clientOf } from "../connect.ts"; export { clientOf };',
  "export const load = () => import(`../core/primitives/result.ts`);",
  "export const load = (name: string) => import(`../core/${name}.ts`);",
  'const path = "../../sdk.ts"; export const load = () => import(path);',
  'export const result: unknown = require("../core/primitives/result.ts");',
  'export type R = typeof import("../core/primitives/result.ts");',
  'export type R = import("../core/primitives/result.ts").Result;',
  'import { Refusal } from "<root>/src/core/primitives/result.ts"; export { Refusal };',
  'import { Refusal } from "<linked>/src/core/primitives/result.ts"; export { Refusal };',
])("Bun lint reports one forbidden face import for %s", async (source) => {
  const linted = await lint(source);

  expect(linted).toEqual({ exitCode: 1, reported: 1 });
});

test.each([
  "export const load = () => import(`../../sdk.ts`);",
  'export const sdk: unknown = require("../../sdk.ts");',
  'export type H = typeof import("../../sdk.ts");',
  'import { s } from "../../vendor/surface/index.ts"; export { s };',
])("Bun lint lets a face reach the SDK and the vendored library with %s", async (source) => {
  const { reported } = await lint(source);

  expect(reported).toBe(0);
});

const CORE_RULE = "programming(core-owner-boundaries)";

// One core file at `at` (under src/core/receipts/, a folder in the middle of the order) whose
// text is `source`, linted against the owner folders.
test.each([
  ['import { turnFiles } from "../turn-runner/launch.ts"; export { turnFiles };', "a later folder"],
  [
    'import { atomic } from "../disk/files-private.ts"; export { atomic };',
    "a file no folder exports",
  ],
  [
    'import { fingerprint } from "../receipts-old/x.ts"; export { fingerprint };',
    "no owner folder",
  ],
  ["export const load = (name: string) => import(`../disk/${name}.ts`);", "a computed specifier"],
  ['export type R = typeof import("../calls/send.ts");', "a later folder by type"],
])("Bun lint refuses a receipts file that imports %s (%s)", async (source) => {
  const linted = await lint(source, "src/core/receipts/probe.ts", CORE_RULE);

  expect(linted).toEqual({ exitCode: 1, reported: 1 });
});

test.each([
  'import { isRecord } from "../disk/files.ts"; export { isRecord };',
  'import { fingerprint } from "./fingerprint.ts"; export { fingerprint };',
  'import type { Settings } from "../env-secrets/env.ts"; export type S = Settings;',
  'import { option } from "../../../sdk.ts"; export { option };',
])("Bun lint lets a receipts file import %s", async (source) => {
  const { reported } = await lint(source, "src/core/receipts/probe.ts", CORE_RULE);

  expect(reported).toBe(0);
});

const EVENTS_RULE = "programming(one-events-reader)";
const EVENTS_IMPORTS = `import { readFileSync } from "node:fs";
import { join, join as joined } from "node:path";
import { eventsFile } from "../events/events.ts";
`;

test.each([
  'export const a = (d: string) => readFileSync(eventsFile(d), "utf8");',
  'export const a = (d: string) => readFileSync(join(d, "events.ndjson"), "utf8");',
  'export const a = (d: string) => readFileSync(joined(d, "events.ndjson"), "utf8");',
  'export const a = (d: string) => readFileSync(`${d}/events.ndjson`, "utf8");',
  'export const a = (d: string) => { const log = joined(d, "events.ndjson"); return readFileSync(log, "utf8"); };',
])("Bun lint refuses a direct read of the events log: %s", async (source) => {
  const linted = await lint(EVENTS_IMPORTS + source, "src/core/views/probe.ts", EVENTS_RULE);

  expect(linted.reported).toBe(1);
});

test("Bun lint lets the transcript read the events log", async () => {
  const source = `${EVENTS_IMPORTS}export const a = (d: string) => readFileSync(join(d, "events.ndjson"), "utf8");`;
  const { reported } = await lint(source, "src/core/events/transcript.ts", EVENTS_RULE);

  expect(reported).toBe(0);
});

test("Bun lint refuses a core file outside every owner folder", async () => {
  const linted = await lint("export const x = 1;", "src/core/loose.ts", CORE_RULE);

  expect(linted).toEqual({ exitCode: 1, reported: 1 });
});

const HTTP_RULE = "programming(one-http-client)";

test.each([
  "export const get = (u: string) => fetch(u, { signal: AbortSignal.timeout(1) });",
  "export const get = (u: string) => globalThis.fetch(u);",
  "export const get = (u: string) => Bun.fetch(u);",
])("Bun lint refuses a bare fetch outside the http client: %s", async (source) => {
  const linted = await lint(source, "src/drivers/probe.ts", HTTP_RULE);

  expect(linted).toEqual({ exitCode: 1, reported: 1 });
});

test.each([
  ["export const get = (u: string) => fetch(u);", "src/core/primitives/http.ts"],
  [
    'type W = { fetch: (u: string) => Promise<Response> }; export const get = (w: W) => w.fetch("x");',
    "src/drivers/probe.ts",
  ],
])("Bun lint lets %s through in %s", async (source, at) => {
  const { reported } = await lint(source, at, HTTP_RULE);

  expect(reported).toBe(0);
});

const ENV_RULE = "programming(env-at-the-edge)";

test.each([
  ['export const home = () => process.env["HOME"];', "src/core/views/probe.ts"],
  ["export const env = () => process.env;", "src/drivers/probe.ts"],
  ["export const path = () => process.env.PATH;", "src/link/probe.ts"],
])("Bun lint refuses a middle read of the environment: %s in %s", async (source, at) => {
  const linted = await lint(source, at, ENV_RULE);

  expect(linted).toEqual({ exitCode: 1, reported: 1 });
});

test.each([
  ["export const env = () => process.env;", "src/core/env-secrets/probe.ts"],
  ["export const env = () => process.env;", "src/bridges/hc-terminal.ts"],
  ["export const env = () => process.env;", "src/core/views/probe.test.ts"],
])("Bun lint lets %s read the environment at the edge %s", async (source, at) => {
  const { reported } = await lint(source, at, ENV_RULE);

  expect(reported).toBe(0);
});

const EFFECT = "programming(effect-return)";
test.each([
  "export function f(b: boolean): void { if (b) return finish(); }",
  "export const f = async (b: boolean): Promise<void> => { if (b) return; return finish(); };",
  "export const p = new Promise<void>((resolve) => { if (done) return resolve(); });",
])("Bun lint catches value returns from effect-only bodies: %s", async (source) => {
  expect((await lint(source, FACE, EFFECT)).reported).toBe(1);
});
test("a nested value-returning callback is not an effect return", async () => {
  const source = "export function f(): void { [1].map(n => { return n + 1; }); return; }";
  expect((await lint(source, FACE, EFFECT)).reported).toBe(0);
});
test("do not discard an awaited result via void", async () => {
  const source = "export const f = async () => void (await work());";
  expect((await lint(source, FACE, "eslint(no-restricted-syntax)")).reported).toBe(1);
});
