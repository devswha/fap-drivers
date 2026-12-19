import type { ContentBlock } from "../core/content.ts";
import { readFileSync } from "node:fs";
import type { DeviceSent, Result, Sent } from "../../sdk.ts";
import { eventsFile, parseLine } from "../core/events.ts";
import { asNumber, asText } from "../core/files.ts";
import type { McpServerInput } from "../core/mcp-servers.ts";
import type { Level, Preset } from "../driver/capabilities.ts";
import type { Driver, RequestsSetting, Surface } from "../driver/contract.ts";
import type { Bench, BenchSetup } from "./bench.ts";
import type { Fact } from "./protocol.ts";

export const CLAUSES = [
  "C01-FIRST",
  "C02-REF",
  "C03-RESUME",
  "C04-ERROR",
  "C05-INTERRUPT",
  "C06-FIFO",
  "C07-STEER",
  "C08-LATE",
  "C09-JSON",
  "C10-USAGE",
  "C11-READY",
  "C12-END",
  "C13-LOST",
  "C14-SEQ",
  "C15-ENV",
] as const;
export type ClauseId = (typeof CLAUSES)[number];

/** Run only for a surface (`--surface`), after CLAUSES, so the pinned list above stays. */
export const SURFACE_CLAUSES = [
  "C16-PIN",
  "C17-APPROVE",
  "C18-FORK",
  "C19-ACCOUNT",
  "C20-RECONF",
] as const;
export type SurfaceClauseId = (typeof SURFACE_CLAUSES)[number];

/**
 * `not_applicable`: the clause cannot be judged the usual way and checks its inverse instead.
 * `not_built`: the clause judges a part the host does not build yet; its detail names the issue.
 */
export type Verdict = "pass" | "fail" | "not_claimed" | "not_applicable" | "not_built";
export type Judged = { readonly verdict: Verdict; readonly detail: string };

export type Kit = {
  /** On a surface run, the driver as that surface runs it. */
  readonly driver: Driver;
  readonly bench: (part: string, setup?: BenchSetup) => Bench;
  /** The driver's legacy surface: a launch fact that names no surface ran this one. */
  readonly legacy?: string;
  /** The surface under test, on a `--surface` run. */
  readonly surface?: Surface;
  /** The surface attaches to a server the bench started, not one the runner owns. */
  readonly attached?: boolean;
};

export type Check = (kit: Kit) => Promise<Judged>;

// A refusal or a broken expectation inside a clause; the kit reports it as that clause's fail.
export class ClauseFailed extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ClauseFailed";
  }
}

export const notClaimed = (detail: string): Judged => ({ verdict: "not_claimed", detail });

export const judge = (
  conditions: readonly (readonly [boolean, string])[],
  detail: string,
): Judged => {
  const failed = conditions.find(([holds]) => !holds);
  return failed === undefined
    ? { verdict: "pass", detail }
    : { verdict: "fail", detail: failed[1] };
};

export const expectOk = <T>(result: Result<T>, what: string): T => {
  if (result.kind === "ok") return result;
  throw new ClauseFailed(`${what}: ${result.error.code}: ${result.error.message}`);
};

const isLocalSent = (sent: Sent | DeviceSent): sent is Sent =>
  "result_path" in sent || "receipt_path" in sent;

/** The kit only ever creates local threads, so a send that answers with a device receipt means
 * the kit judged a thread it cannot see; that fails the clause instead of guessing at it. */
export const localReceipt = (sent: Sent | DeviceSent): Sent => {
  if (isLocalSent(sent)) return sent;
  throw new ClauseFailed(`a device receipt reached a kit thread: ${JSON.stringify(sent)}`);
};

export const required = <T>(value: T | undefined, what: string): T => {
  if (value === undefined) throw new ClauseFailed(`${what} did not happen within the wait`);
  return value;
};

/** A message no harness answer or flag holds by chance, so its presence is the evidence. */
export const probe = (label: string): string => `conformance ${label} ${crypto.randomUUID()}`;

// A `device` among the caller's create parameters names the machine the thread is created on,
// which is how a relay driver is given the device it reaches.
export const startThread = async (
  kit: Kit,
  bench: Bench,
  params: {
    readonly prompt?: string;
    readonly content?: readonly ContentBlock[];
    readonly json_schema?: Readonly<Record<string, unknown>>;
    readonly permission_preset?: Preset;
    readonly fork_from?: string;
    readonly reasoning?: Level;
    readonly cwd?: string;
    readonly requests?: RequestsSetting;
    readonly mcp_servers?: readonly McpServerInput[];
  },
): Promise<string> => {
  await bench.serving;
  const { device, ...create } = bench.create;
  const on = typeof device === "string" ? bench.client.device(device) : bench.client.here;
  return expectOk(
    await on.thread_create({ ...create, harness: kit.driver.id, ...params }),
    "thread_create",
  ).thread.thread;
};

export const stdinWith = (facts: readonly Fact[], token: string): Fact[] =>
  facts.filter((fact) => fact.kind === "stdin" && fact.text.includes(token));

export const launches = (facts: readonly Fact[]) =>
  facts.flatMap((fact) => (fact.kind === "launch" ? [fact] : []));

export type LoggedEvent = {
  readonly seq: number | undefined;
  readonly kind: string;
  readonly turn_id: string;
};

/** Every line of the thread's events.ndjson; a line that is not an event has no seq. */
export const loggedEvents = (threadDir: string): LoggedEvent[] =>
  readFileSync(eventsFile(threadDir), "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => {
      const event = parseLine(line);
      return {
        seq: asNumber(event?.["seq"]),
        kind: asText(event?.["kind"]) ?? "",
        turn_id: asText(event?.["turn_id"]) ?? "",
      };
    });
