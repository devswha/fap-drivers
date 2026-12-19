#!/usr/bin/env bun
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { isRecord } from "./src/core/disk/files.ts";
import { openBench, type Bench, type KitOptions } from "./src/conformance/bench.ts";
import {
  CLAUSES,
  SURFACE_CLAUSES,
  type Check,
  type ClauseId,
  type Judged,
  type Kit,
  type SurfaceClauseId,
  type Verdict,
} from "./src/conformance/clause.ts";
import { fifo, interrupt, late, steer } from "./src/conformance/control.ts";
import { end, json, ready, usage } from "./src/conformance/output.ts";
import { env, lost, seq } from "./src/conformance/recovery.ts";
import { failure, first, ref, resume } from "./src/conformance/session.ts";
import { account, approve, fork, pin } from "./src/conformance/surface.ts";
import { reconf } from "./src/conformance/surface-reconf.ts";
import { ACP_CHECKS, ACP_CLAUSES, type AcpClauseId } from "./src/conformance/acp.ts";
import {
  EVENT_CHECKS,
  EVENT_CLAUSES,
  NOT_BUILT,
  SPEC_ONLY_ISSUE,
  type EventClauseId,
} from "./src/conformance/events.ts";
import type { DriverFactory } from "./src/driver-kit/contract.ts";
import { kit as driverKit } from "./src/driver-kit/kit.ts";
import { acpDriver } from "./src/driver-kit/acp.ts";
import { fapDriver } from "./src/driver-kit/fap.ts";
import { findSurface, legacySurface, onSurface, surfacesOf } from "./src/driver-kit/surfaces.ts";
import { parseSpec, type FapSpec } from "./src/driver-kit/fap-spec.ts";

export {
  CLAUSES,
  SURFACE_CLAUSES,
  type ClauseId,
  type SurfaceClauseId,
  type Verdict,
} from "./src/conformance/clause.ts";
export type { KitOptions } from "./src/conformance/bench.ts";
export type { KitServer } from "./src/conformance/bench-server.ts";

export { ACP_CLAUSES, type AcpClauseId } from "./src/conformance/acp.ts";
export { EVENT_CLAUSES, type EventClauseId } from "./src/conformance/events.ts";

type AnyClause = ClauseId | SurfaceClauseId | AcpClauseId | EventClauseId;

export type ClauseResult = {
  readonly clause: AnyClause;
  readonly verdict: Verdict;
  readonly detail: string;
};

const CHECKS: Readonly<Record<ClauseId, Check>> = {
  "C01-FIRST": first,
  "C02-REF": ref,
  "C03-RESUME": resume,
  "C04-ERROR": failure,
  "C05-INTERRUPT": interrupt,
  "C06-FIFO": fifo,
  "C07-STEER": steer,
  "C08-LATE": late,
  "C09-JSON": json,
  "C10-USAGE": usage,
  "C11-READY": ready,
  "C12-END": end,
  "C13-LOST": lost,
  "C14-SEQ": seq,
  "C15-ENV": env,
};

const SURFACE_CHECKS: Readonly<Record<SurfaceClauseId, Check>> = {
  "C16-PIN": pin,
  "C17-APPROVE": approve,
  "C18-FORK": fork,
  "C19-ACCOUNT": account,
  "C20-RECONF": reconf,
};

// On a surface run every clause judges the driver as that surface runs it.
// Without a named surface a driver that lists surfaces is judged as it was before them, on its
// legacy surface; one that lists none is judged as it is.
const kitDriver = (factory: DriverFactory, options: KitOptions) => {
  const driver = factory(driverKit);
  const named =
    options.surface ?? (driver.surfaces === undefined ? undefined : legacySurface(driver));
  if (named === undefined) return { driver };
  const surface = findSurface(driver, named);
  if (surface === undefined) {
    const ids = surfacesOf(driver).map((each) => each.id);
    throw new TypeError(
      `${driver.id} has no surface "${options.surface}": one of ${ids.join(", ")}`,
    );
  }
  return { driver: onSurface(driver, surface), surface, legacy: legacySurface(driver) };
};

// A clause that throws (a refusal, a wait that ran out, a corrupt state file) has failed; so has
// one that leaves a harness process running behind it, whatever it judged.
const runClause = async (
  clause: AnyClause,
  check: Check,
  factory: DriverFactory,
  options: KitOptions,
): Promise<ClauseResult> => {
  const { driver, surface, legacy } = kitDriver(factory, options);
  const benches: Bench[] = [];
  const kit: Kit = {
    driver,
    ...(surface === undefined ? {} : { surface }),
    ...(legacy === undefined ? {} : { legacy }),
    ...(options.server === undefined ? {} : { attached: true }),
    bench: (part, setup) => {
      const pinned = surface === undefined ? options : { ...options, surface: surface.id };
      const bench = openBench(join(options.state_dir, clause, part), driver.id, pinned, setup);
      benches.push(bench);
      return bench;
    },
  };
  let judged: Judged;
  try {
    judged = await check(kit);
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    judged = { verdict: "fail", detail: error.message };
  }
  const left = (await Promise.all(benches.map((bench) => bench.close()))).flatMap(
    (problem) => problem ?? [],
  );
  return left.length > 0 && judged.verdict !== "fail"
    ? { clause, verdict: "fail", detail: left.join("; ") }
    : { clause, ...judged };
};

/**
 * Runs every clause, in the pinned order, through the real SDK and runner against `binary`, each
 * in its own folder under `state_dir`; with `surface`, C16 to C20 follow on that surface, and on
 * an `acp-` surface the ACP wire clauses after them, and with `events` the event clauses last. The driver must be loadable by its id: a built-in, or an
 * external file in a folder named by `env.FAP_DRIVERS_PATH` (see `driverFolder`).
 */
export const runConformance = async (
  factory: DriverFactory,
  options: KitOptions,
): Promise<ClauseResult[]> => {
  kitDriver(factory, options);
  const wanted = (clause: string) => options.clauses?.includes(clause) ?? true;
  const results: ClauseResult[] = [];
  for (const clause of CLAUSES.filter(wanted)) {
    results.push(await runClause(clause, CHECKS[clause], factory, options));
  }
  if (options.surface !== undefined)
    for (const clause of SURFACE_CLAUSES.filter(wanted)) {
      results.push(await runClause(clause, SURFACE_CHECKS[clause], factory, options));
    }
  if (options.surface?.startsWith("acp-") === true)
    for (const clause of ACP_CLAUSES.filter(wanted)) {
      results.push(await runClause(clause, ACP_CHECKS[clause], factory, options));
    }
  if (options.events !== true) return results;
  for (const clause of EVENT_CLAUSES.filter(wanted)) {
    const check = EVENT_CHECKS[clause];
    results.push(
      check === undefined
        ? {
            clause,
            verdict: "not_built",
            detail: `spec only, ${SPEC_ONLY_ISSUE}: ${NOT_BUILT[clause] ?? "not built"}`,
          }
        : await runClause(clause, check, factory, options),
    );
  }
  return results;
};

const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;

/** A driver folder whose one file re-exports `name` from `file` as the registry's `driver`. */
export const driverFolder = (file: string, name: string, dir: string): string => {
  if (!IDENTIFIER.test(name)) throw new TypeError(`${name} is not an export name`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "driver.ts"),
    `export { ${name} as driver } from ${JSON.stringify(resolve(file))};\n`,
  );
  return dir;
};

const isFactory = (value: unknown): value is DriverFactory => typeof value === "function";

/** A FAP spec file as a driver factory, so the kit runs against an agent that has no driver code. */
export const specFactory =
  (spec: FapSpec): DriverFactory =>
  (kit) =>
    spec.wire === "acp" ? acpDriver(spec, kit) : fapDriver(spec, kit);

const specFolder = (file: string, dir: string): string => {
  mkdirSync(dir, { recursive: true });
  copyFileSync(file, join(dir, basename(file)));
  return dir;
};

// A spec file's agent is found on PATH, as a driver's is, unless --binary names it.
const fromSpec = async (
  file: string,
  binary: string | undefined,
): Promise<
  { factory: DriverFactory; binary: string; folder: (dir: string) => string } | string
> => {
  const spec = parseSpec(await Bun.file(file).text());
  if ("reason" in spec) return `${file}: ${spec.reason}`;
  const [program = ""] = spec.command;
  const found = binary ?? (program.includes("/") ? program : (Bun.which(program) ?? undefined));
  if (found === undefined) return `${program} is not on PATH; pass --binary`;
  return { factory: specFactory(spec), binary: found, folder: (dir) => specFolder(file, dir) };
};

const USAGE =
  "usage: bun conformance.ts --driver <file.ts> --binary <path> [--export <name>] [--create '<json>']\n" +
  "         [--surface <id> [--server '<argv>' --server-ready <path> [--server-env KEY=VALUE]...]]\n" +
  "       bun conformance.ts --driver <spec.json> [--binary <path>] [--create '<json>']";

// `--create` is a JSON object merged into every thread_create; '{"device":"<id>"}' names the
// machine the threads are created on.
const parseCreate = (text: string | undefined): Readonly<Record<string, unknown>> | undefined => {
  if (text === undefined) return {};
  try {
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? parsed : undefined;
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
};

/** What a run asks beyond the binary: create parameters, a surface, the server it attaches to. */
type RunAsk = Pick<KitOptions, "create" | "surface" | "server">;

const report = async (
  factory: DriverFactory,
  binary: string,
  folder: (dir: string) => string,
  ask: RunAsk,
): Promise<number> => {
  const base = mkdtempSync(join(realpathSync(tmpdir()), "omo-harness-conformance-"));
  try {
    const results = await runConformance(factory, {
      ...ask,
      binary: resolve(binary),
      state_dir: join(base, "state"),
      env: { FAP_DRIVERS_PATH: folder(join(base, "drivers")) },
    });
    for (const result of results)
      console.log(`${result.clause} ${result.verdict} ${result.detail}`);
    return results.some((result) => result.verdict === "fail") ? 1 : 0;
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
};

const checkSpec = async (
  file: string,
  binary: string | undefined,
  createText: string | undefined,
): Promise<number> => {
  const create = parseCreate(createText);
  const made = await fromSpec(file, binary);
  if (create === undefined || typeof made === "string") {
    console.error(`${typeof made === "string" ? made : "--create is not a JSON object"}\n${USAGE}`);
    return 2;
  }
  return report(made.factory, made.binary, made.folder, { create });
};

const pairs = (entries: readonly string[]): Record<string, string> | undefined => {
  const parsed = entries.map((entry) => {
    const at = entry.indexOf("=");
    return at <= 0 ? undefined : ([entry.slice(0, at), entry.slice(at + 1)] as const);
  });
  return parsed.every((pair) => pair !== undefined) ? Object.fromEntries(parsed) : undefined;
};

type Flags = {
  readonly surface?: string | undefined;
  readonly server?: string | undefined;
  readonly "server-ready"?: string | undefined;
  readonly "server-env"?: string[] | undefined;
};

// A server needs a surface to attach to and a ready path to wait for; a word of its argv may
// hold {home}, the bench's own folder.
const serverAsk = (values: Flags): RunAsk | string => {
  const { surface, server } = values;
  const readyPath = values["server-ready"];
  if (server === undefined) {
    return readyPath === undefined && values["server-env"] === undefined
      ? { ...(surface === undefined ? {} : { surface }) }
      : "--server-ready and --server-env need --server";
  }
  const serverEnv = pairs(values["server-env"] ?? []);
  if (surface === undefined || readyPath === undefined)
    return "--server needs --surface and --server-ready";
  if (serverEnv === undefined) return "--server-env takes KEY=VALUE";
  const argv = server.split(/\s+/).filter((word) => word !== "");
  return { surface, server: { argv, env: serverEnv, ready: readyPath } };
};

const main = async (): Promise<number> => {
  const { values } = parseArgs({
    args: Bun.argv.slice(2),
    options: {
      driver: { type: "string" },
      binary: { type: "string" },
      export: { type: "string" },
      create: { type: "string" },
      surface: { type: "string" },
      server: { type: "string" },
      "server-ready": { type: "string" },
      "server-env": { type: "string", multiple: true },
    },
    strict: true,
  });
  const { driver: file, binary } = values;
  if (file?.endsWith(".json") === true) return checkSpec(file, binary, values.create);
  if (file === undefined || binary === undefined) {
    console.error(USAGE);
    return 2;
  }
  const create = parseCreate(values.create);
  const asked = serverAsk(values);
  if (create === undefined || typeof asked === "string") {
    console.error(
      `${typeof asked === "string" ? asked : "--create is not a JSON object"}\n${USAGE}`,
    );
    return 2;
  }
  const name = values.export ?? "driver";
  const module: unknown = await import(resolve(file));
  const factory = isRecord(module) ? module[name] : undefined;
  if (!isFactory(factory)) {
    console.error(`${file} has no export ${name} that is a function\n${USAGE}`);
    return 2;
  }
  return report(factory, binary, (dir) => driverFolder(file, name, dir), { ...asked, create });
};

if (import.meta.main) process.exitCode = await main();
