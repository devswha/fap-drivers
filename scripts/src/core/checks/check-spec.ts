import { resolve } from "node:path";
import { asNumber, asText, asTexts, CorruptStateError, isRecord } from "../disk/files.ts";
import { Refusal } from "../primitives/result.ts";

// What thread_create's `checks` holds: commands the runner itself runs after every turn of the
// thread (checks.ts), so a parent reads what was observed instead of what a child reported.

export const DEFAULT_CHECK_TIMEOUT_MS = 600_000;
export const MAX_CHECK_TIMEOUT_MS = 3_600_000;

export type CheckSpec = {
  readonly id: string;
  /** Run with `/bin/sh -c` in `cwd`. */
  readonly command: string;
  /** Stored resolved against the thread's cwd; as given, relative to it. */
  readonly cwd?: string;
  /** Files, folders or globs against `cwd` whose content makes the check's input. */
  readonly inputs?: readonly string[];
  /** Files, folders or globs against `cwd` hashed after the check ran. */
  readonly artifacts?: readonly string[];
  readonly timeout_ms?: number;
};

const refuse = (message: string, details: Readonly<Record<string, unknown>>): never => {
  throw new Refusal("invalid_arguments", message, {
    next_action: "Give each check a unique non-empty id and command, and a whole timeout_ms.",
    details,
  });
};

/** What the parser took for `checks`, refused where it says nothing a runner could run. */
export const checkList = (specs: readonly CheckSpec[]): readonly CheckSpec[] => {
  const seen = new Set<string>();
  for (const [at, spec] of specs.entries()) {
    if (spec.id.trim() === "") refuse(`checks[${at}].id is empty.`, { index: at });
    if (seen.has(spec.id)) refuse(`checks names the id ${spec.id} twice.`, { id: spec.id });
    seen.add(spec.id);
    if (spec.command.trim() === "") refuse(`checks[${at}].command is empty.`, { id: spec.id });
    const { timeout_ms } = spec;
    if (timeout_ms !== undefined && !(timeout_ms >= 1 && timeout_ms <= MAX_CHECK_TIMEOUT_MS))
      refuse(`checks[${at}].timeout_ms must be from 1 to ${MAX_CHECK_TIMEOUT_MS}.`, {
        id: spec.id,
      });
  }
  return specs;
};

/** The checks as a thread keeps them: each cwd resolved against the thread's own. */
export const resolveChecks = (specs: readonly CheckSpec[], cwd: string): readonly CheckSpec[] =>
  specs.map((spec) => ({ ...spec, cwd: resolve(cwd, spec.cwd ?? ".") }));

const storedSpec = (value: unknown, path: string): CheckSpec => {
  const id = isRecord(value) ? asText(value["id"]) : undefined;
  const command = isRecord(value) ? asText(value["command"]) : undefined;
  if (!isRecord(value) || id === undefined || command === undefined)
    throw new CorruptStateError(path, "holds a check without an id or a command");
  const cwd = asText(value["cwd"]);
  const timeout_ms = asNumber(value["timeout_ms"]);
  return {
    id,
    command,
    ...(cwd === undefined ? {} : { cwd }),
    ...(Array.isArray(value["inputs"]) ? { inputs: asTexts(value["inputs"]) } : {}),
    ...(Array.isArray(value["artifacts"]) ? { artifacts: asTexts(value["artifacts"]) } : {}),
    ...(timeout_ms === undefined ? {} : { timeout_ms }),
  };
};

/** The checks a stored thread record holds; undefined on one created without any. */
export const storedChecks = (value: unknown, path: string): readonly CheckSpec[] | undefined =>
  Array.isArray(value) ? value.map((spec) => storedSpec(spec, path)) : undefined;
