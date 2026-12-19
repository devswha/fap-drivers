import type { Env, TurnIo } from "./contract.ts";
import { signalGroup } from "../core/child.ts";
import { childEnv } from "../core/env.ts";
import { asText, isRecord } from "../core/files.ts";
import { Refusal } from "../core/result.ts";
import { deliveryUnknown, outcomeOfCode, type Op } from "../device/omo-outcome.ts";

// The steps of the omo driver, which drives sessions through the account relay: one short `omo` command each, whose stdout is one JSON
// document, plus the readers of the documents those commands print. They live here because
// every file in src/drivers is loaded as a driver.

const STDERR_TAIL = 600;
const HOOK_TIMEOUT_MS = 60_000;

/** The names the relay's `omo` children never see, as for every omo child. */
export const SCRUB = ["PI_*", "SENPI_*", "OMO_*"] as const;

export type Answer = {
  readonly code: number | null;
  readonly json: unknown;
  readonly stderr: string;
};

/** A step; `deadline_ms` ends it (its group killed) when it has not answered by then. */
export type Run = (
  args: readonly string[],
  deadline_ms?: number,
  canceled?: AbortSignal,
) => Promise<Answer>;

const parseDocument = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
};

export type Place = { readonly binary: string; readonly cwd: string; readonly env: Env };

/**
 * Runs a step inside a turn, through the core, so the core owns the process and its record.
 * Each step gets a log of its own (`conversation` scope) whose lines the core appends to the
 * turn's raw.ndjson: steps sharing the turn's own stdout file would write over each other.
 */
export const runThrough =
  (io: TurnIo, place: Place): Run =>
  async (args, deadline_ms, canceled) => {
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(place.env)) if (value !== undefined) env[key] = value;
    const child = io.spawn({
      argv: [place.binary, ...args],
      scope: "conversation",
      cwd: place.cwd,
      env,
      stdin: { kind: "ignore" },
    });
    const kill = () => signalGroup(child.pid, "SIGKILL");
    canceled?.addEventListener("abort", kill, { once: true });
    const late = deadline_ms === undefined ? undefined : setTimeout(kill, deadline_ms);
    try {
      const lines: string[] = [];
      for await (const line of child.lines) lines.push(line);
      const exit = await child.exited;
      return {
        code: exit.code,
        json: parseDocument(lines.join("\n")),
        stderr: await child.stderr(),
      };
    } finally {
      clearTimeout(late);
      canceled?.removeEventListener("abort", kill);
    }
  };

/** Runs a step outside any turn (prepare and the hooks), where no runner owns a process. */
export const runDirect =
  (binary: string, env: Env): Run =>
  async (args) => {
    const child = Bun.spawn([binary, ...args], {
      env: childEnv(env, { scrub: SCRUB }),
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      timeout: HOOK_TIMEOUT_MS,
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    return { code, json: parseDocument(stdout), stderr };
  };

export const isOk = (answer: Answer): boolean =>
  answer.code === 0 && isRecord(answer.json) && answer.json["kind"] === "ok";

const errorOf = (answer: Answer) => {
  const error = isRecord(answer.json) ? answer.json["error"] : undefined;
  return isRecord(error) ? error : undefined;
};

/** The refusal's own reason when the device gave one, else its message, else the stderr tail. */
export const failureOf = (answer: Answer, what: string): string => {
  const error = errorOf(answer);
  const details = isRecord(error?.["details"]) ? error["details"] : undefined;
  const tail = answer.stderr.trim().slice(-STDERR_TAIL);
  return (
    asText(details?.["reason"]) ??
    asText(error?.["message"]) ??
    (tail === "" ? `${what} exited ${answer.code} with no answer` : tail)
  );
};

export const refusalOf = (answer: Answer, what: string): Refusal => {
  const error = errorOf(answer);
  const next_action = asText(error?.["next_action"]);
  return new Refusal("unsupported", asText(error?.["message"]) ?? failureOf(answer, what), {
    ...(next_action === undefined ? {} : { next_action }),
    details: { code: asText(error?.["code"]) ?? "unknown", reason: failureOf(answer, what) },
  });
};

/**
 * A step that changes the session and did not answer ok: omo's refusal of it before it changed
 * anything stands; any other answer, or none, leaves it unknown whether the step ran.
 */
export const changeRefused = (answer: Answer, what: string, op: Op): Refusal => {
  const code = asText(errorOf(answer)?.["code"]);
  const refusal = refusalOf(answer, what);
  // The CLI model verb sets only the model: an explicit engine refusal is not a lost reply.
  return (op === "set_model" && code === "unsupported") ||
    (code !== undefined && outcomeOfCode(op, code) === "not_delivered")
    ? refusal
    : deliveryUnknown(refusal);
};

type Device = {
  readonly id: string;
  readonly name: string;
  readonly online: boolean;
  readonly self: boolean;
};

const parseDevices = (json: unknown): Device[] =>
  (Array.isArray(json) ? json : []).flatMap((row: unknown) => {
    if (!isRecord(row)) return [];
    const id = asText(row["id"]);
    if (id === undefined) return [];
    const name = asText(row["name"]) ?? "";
    return [{ id, name, online: row["online"] === true, self: row["self"] === true }];
  });

const unavailable = (message: string, details: Readonly<Record<string, unknown>>): Refusal =>
  new Refusal("device_unavailable", message, {
    next_action: "Pass a device id from `omo remote devices` that is online.",
    details,
  });

/** A device id, or a name only one device carries, that is online now; its id. */
export const resolveDevice = (json: unknown, wanted: string): string => {
  const devices = parseDevices(json);
  const byId = devices.filter((device) => device.id === wanted);
  const found = byId.length > 0 ? byId : devices.filter((device) => device.name === wanted);
  const [device, ...more] = found;
  if (device === undefined) throw unavailable(`No device "${wanted}" on this account.`, {});
  if (more.length > 0) {
    const candidates = found.map((each) => each.id);
    throw unavailable(`More than one device is named "${wanted}".`, { candidates });
  }
  if (!device.online) throw unavailable(`Device "${wanted}" is offline.`, { device: device.id });
  return device.id;
};

/** This machine's own device on the relay, online now; its id. */
export const selfDevice = (json: unknown): string => {
  const own = parseDevices(json).find((device) => device.self);
  if (own?.online === true) return own.id;
  throw new Refusal(
    "device_unavailable",
    own === undefined
      ? "The relay lists no device for this machine."
      : "This machine is offline on the relay.",
    { next_action: "Check `omo remote status`; the device service may not be connected." },
  );
};

export type Row = { readonly state: string; readonly online: boolean };

export const rowOf = (json: unknown, ref: string): Row | undefined => {
  const rows: unknown = isRecord(json) ? json["rows"] : undefined;
  const row = (Array.isArray(rows) ? rows : []).find(
    (each: unknown) => isRecord(each) && each["durable_id"] === ref,
  );
  if (!isRecord(row)) return undefined;
  const device = isRecord(row["device"]) ? row["device"] : {};
  return { state: asText(row["state"]) ?? "", online: device["online"] !== false };
};

type Item = { readonly role: string; readonly text: string };

// An item's content is itself JSON: a list of parts for a message, a string for a notice.
const textOf = (content: unknown): string => {
  const parsed = typeof content === "string" ? parseDocument(content) : content;
  if (typeof parsed === "string") return parsed;
  if (!Array.isArray(parsed)) return typeof content === "string" ? content : "";
  return parsed
    .flatMap((part: unknown) =>
      isRecord(part) && part["type"] === "text" ? (asText(part["text"]) ?? []) : [],
    )
    .join("");
};

/**
 * The text of the last assistant item after this turn's own user item (one of `sent`), or
 * undefined when the transcript does not hold that item or no answer follows it yet.
 */
export const answerOf = (json: unknown, sent: readonly string[]): string | undefined => {
  const raw: unknown = isRecord(json) ? json["items"] : undefined;
  const items: Item[] = (Array.isArray(raw) ? raw : []).flatMap((item: unknown) =>
    isRecord(item) ? [{ role: asText(item["role"]) ?? "", text: textOf(item["content"]) }] : [],
  );
  const asked = items.findLastIndex((item) => item.role === "user" && sent.includes(item.text));
  if (asked === -1) return undefined;
  return items.slice(asked + 1).findLast((item) => item.role === "assistant" && item.text !== "")
    ?.text;
};

/**
 * True when the turn's raw record, every step's answer in order, holds the receipt of a taken
 * send. Its absence means the send may or may not have reached the device.
 */
export const wasSent = (lines: readonly string[]): boolean => {
  let start = 0;
  for (let end = 1; end <= lines.length; end += 1) {
    const json = parseDocument(lines.slice(start, end).join("\n"));
    if (json === undefined) continue;
    if (isRecord(json) && json["kind"] === "ok" && "delivery" in json) return true;
    start = end;
  }
  return false;
};

/** One turn's session, the texts this turn may have sent, and how its steps run. */
export type Turn = {
  readonly ref: string;
  readonly sent: readonly string[];
  readonly io: TurnIo;
  readonly run: Run;
};
