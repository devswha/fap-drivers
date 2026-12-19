import { join } from "node:path";
import type { Env } from "../../driver-kit/contract.ts";
import type { CheckBoundary, CheckExit } from "./check-exec.ts";
import { filesHash, inputHash, outputHash } from "./check-hash.ts";
import { DEFAULT_CHECK_TIMEOUT_MS, type CheckSpec } from "./check-spec.ts";
import { asNumber, asText, isRecord, readJson, writeJson } from "../disk/files.ts";

// What the runner observed about a thread's checks once a turn ended: one receipt per check. A
// check whose definition, input files and artifacts are as they were at its last receipt is not
// run again; that receipt is answered with `reused: true`. A check that ran past its timeout or
// could not be started is a failing receipt with an `error`, never a failure of the turn, and it
// is never reused: the next turn runs it again.

export type CheckReceipt = {
  readonly id: string;
  readonly exit_code: number;
  readonly input_hash: string;
  readonly output_hash: string;
  readonly artifact_hash: string;
  readonly reused: boolean;
  readonly ran_at: string;
  /** `timed_out: ...` or `not_started: ...`; absent when the command ran to its exit. */
  readonly error?: string;
};

const TIMED_OUT = 124;
const NOT_STARTED = 127;

/** The last receipt of each check that ran to its exit, by id: what a later turn may reuse. */
const ledgerFile = (threadDir: string): string => join(threadDir, "checks.json");

const parseReceipt = (value: unknown): CheckReceipt | undefined => {
  if (!isRecord(value)) return undefined;
  const id = asText(value["id"]);
  const exit_code = asNumber(value["exit_code"]);
  const input_hash = asText(value["input_hash"]);
  const output_hash = asText(value["output_hash"]);
  const artifact_hash = asText(value["artifact_hash"]);
  const ran_at = asText(value["ran_at"]);
  const error = asText(value["error"]);
  if (
    id === undefined ||
    exit_code === undefined ||
    input_hash === undefined ||
    output_hash === undefined ||
    artifact_hash === undefined ||
    ran_at === undefined
  )
    return undefined;
  const reused = value["reused"] === true;
  const fields = { id, exit_code, input_hash, output_hash, artifact_hash, reused, ran_at };
  return { ...fields, ...(error === undefined ? {} : { error }) };
};

/** The receipts a stored turn result holds; undefined on a turn that ran no check. */
export const storedReceipts = (value: unknown): readonly CheckReceipt[] | undefined =>
  Array.isArray(value)
    ? value.map(parseReceipt).filter((receipt) => receipt !== undefined)
    : undefined;

const readLedger = async (threadDir: string): Promise<ReadonlyMap<string, CheckReceipt>> => {
  const json = await readJson(ledgerFile(threadDir));
  const receipts = storedReceipts(json?.["receipts"]) ?? [];
  return new Map(receipts.map((receipt) => [receipt.id, receipt]));
};

export type CheckSetting = {
  readonly threadDir: string;
  readonly env: Env;
  readonly boundary: CheckBoundary;
};

type Ran = CheckExit | { readonly error: string; readonly exit_code: number };

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

// The executor's promise is left to settle on its own once the timeout fired: a command that
// keeps its pipes open past the kill never holds the turn's result back.
const execute = async (spec: CheckSpec, cwd: string, setting: CheckSetting): Promise<Ran> => {
  const { exec, clock } = setting.boundary;
  const timeout = spec.timeout_ms ?? DEFAULT_CHECK_TIMEOUT_MS;
  const stop = new AbortController();
  const timer = new AbortController();
  try {
    const running = exec({ command: spec.command, cwd, env: setting.env, signal: stop.signal });
    const late = clock.after(timeout, timer.signal).then(() => undefined);
    const ran = await Promise.race([running, late]);
    if (ran !== undefined) return ran;
    stop.abort();
    running.catch(() => undefined);
    return { exit_code: TIMED_OUT, error: `timed_out: the check ran past ${timeout} ms.` };
  } catch (error) {
    return { exit_code: NOT_STARTED, error: `not_started: ${messageOf(error)}` };
  } finally {
    timer.abort();
  }
};

const ranAt = (setting: CheckSetting): string =>
  new Date(setting.boundary.clock.now()).toISOString();

const unstarted = (id: string, input_hash: string, at: string, error: unknown): CheckReceipt => {
  const empty = outputHash("", "");
  const fields = { input_hash, output_hash: empty, artifact_hash: empty, reused: false };
  return {
    id,
    exit_code: NOT_STARTED,
    ...fields,
    ran_at: at,
    error: `not_started: ${messageOf(error)}`,
  };
};

const runOne = async (
  spec: CheckSpec,
  last: CheckReceipt | undefined,
  setting: CheckSetting,
): Promise<CheckReceipt> => {
  const cwd = spec.cwd ?? setting.threadDir;
  let input_hash = "";
  try {
    input_hash = await inputHash(spec, cwd);
    const artifacts = spec.artifacts ?? [];
    if (
      last?.error === undefined &&
      last?.input_hash === input_hash &&
      last.artifact_hash === (await filesHash(cwd, artifacts))
    )
      return { ...last, reused: true };
    const started = ranAt(setting);
    const ran = await execute(spec, cwd, setting);
    const output = "error" in ran ? outputHash("", "") : outputHash(ran.stdout, ran.stderr);
    return {
      id: spec.id,
      exit_code: ran.exit_code,
      input_hash,
      output_hash: output,
      artifact_hash: await filesHash(cwd, artifacts),
      reused: false,
      ran_at: started,
      ...("error" in ran ? { error: ran.error } : {}),
    };
  } catch (error) {
    return unstarted(spec.id, input_hash, ranAt(setting), error);
  }
};

const runAll = async (
  specs: readonly CheckSpec[],
  setting: CheckSetting,
): Promise<readonly CheckReceipt[]> => {
  const ledger = await readLedger(setting.threadDir);
  const receipts: CheckReceipt[] = [];
  for (const spec of specs) receipts.push(await runOne(spec, ledger.get(spec.id), setting));
  const kept = receipts.filter((receipt) => receipt.error === undefined);
  await writeJson(ledgerFile(setting.threadDir), {
    receipts: kept.map((receipt) => ({ ...receipt, reused: false })),
  });
  return receipts;
};

/**
 * Runs (or reuses) every check of the thread in order and keeps the receipts a later turn reuses.
 * Never throws: a ledger that cannot be read or written fails every check, naming why.
 */
export const runChecks = async (
  specs: readonly CheckSpec[],
  setting: CheckSetting,
): Promise<readonly CheckReceipt[]> => {
  try {
    return await runAll(specs, setting);
  } catch (error) {
    return specs.map((spec) => unstarted(spec.id, "", ranAt(setting), error));
  }
};
