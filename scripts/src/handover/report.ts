import { asNumber, asText, asTexts, isRecord } from "../core/disk/files.ts";

/** What a worker may say about its own work. Only the verifier's `lane_accept` says done. */
export const LANE_STATUSES = ["delivered", "partial", "blocked"] as const;
export type LaneStatus = (typeof LANE_STATUSES)[number];

const COMMAND = {
  type: "object",
  properties: {
    command: { type: "string" },
    exit_code: { type: "integer" },
    ran: { type: "integer", description: "How many tests or checks ran. Zero is not a pass." },
    failed: { type: "integer", description: "How many of them failed." },
    input_hash: { type: "string", description: "The head or tree the command ran against." },
    valid_until: {
      type: "string",
      description: "ISO 8601 time with Z or an offset after which this result no longer counts.",
    },
  },
  required: ["command", "exit_code", "ran", "failed", "input_hash", "valid_until"],
  additionalProperties: false,
} as const;

/** Version 2: a status and, per command, what ran, against which input, and for how long. */
export const REPORT_SCHEMA = {
  type: "object",
  properties: {
    status: { type: "string", enum: LANE_STATUSES },
    summary: { type: "string" },
    files_changed: { type: "array", items: { type: "string" } },
    commands: { type: "array", items: COMMAND },
    screenshots: { type: "array", items: { type: "string" } },
    deviations: { type: "array", items: { type: "string" } },
    unverified: { type: "array", items: { type: "string" } },
  },
  required: [
    "status",
    "summary",
    "files_changed",
    "commands",
    "screenshots",
    "deviations",
    "unverified",
  ],
  additionalProperties: false,
} as const;

export type Check = {
  readonly command: string;
  readonly exit_code: number;
  readonly ran: number;
  readonly failed: number;
  readonly input_hash: string;
  readonly valid_until: string;
};

export type LegacyCommand = { readonly command: string; readonly exit_code: number };

type Body = {
  readonly summary: string;
  readonly files_changed: readonly string[];
  readonly screenshots: readonly string[];
  readonly deviations: readonly string[];
  readonly unverified: readonly string[];
};

/**
 * A parsed report. A version 1 report (an older skill on another machine wrote it) has status
 * `unknown`, which `lane_accept` never accepts.
 */
export type Report =
  | (Body & { readonly status: LaneStatus; readonly commands: readonly Check[] })
  | (Body & { readonly status: "unknown"; readonly commands: readonly LegacyCommand[] });

const isStatus = (value: unknown): value is LaneStatus =>
  LANE_STATUSES.some((status) => status === value);

const legacyCommand = (row: unknown): LegacyCommand | undefined => {
  if (!isRecord(row)) return undefined;
  const command = asText(row["command"]);
  const exit_code = asNumber(row["exit_code"]);
  return command === undefined || exit_code === undefined ? undefined : { command, exit_code };
};

const count = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : undefined;

// A time a reader in any zone reads alike: ISO 8601 with Z or an offset.
const ZONED = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;

const check = (row: unknown): Check | undefined => {
  const legacy = legacyCommand(row);
  if (legacy === undefined || !isRecord(row) || !Number.isInteger(legacy.exit_code))
    return undefined;
  const ran = count(row["ran"]);
  const failed = count(row["failed"]);
  const input_hash = asText(row["input_hash"]);
  const valid_until = asText(row["valid_until"]);
  return ran === undefined ||
    failed === undefined ||
    input_hash === undefined ||
    valid_until === undefined ||
    !ZONED.test(valid_until) ||
    Number.isNaN(Date.parse(valid_until))
    ? undefined
    : { ...legacy, ran, failed, input_hash, valid_until };
};

// All rows or nothing: one row the reader cannot read makes the whole report unreadable.
const every = <T>(rows: readonly unknown[], read: (row: unknown) => T | undefined) => {
  const values = rows.flatMap((row) => {
    const value = read(row);
    return value === undefined ? [] : [value];
  });
  return values.length === rows.length ? values : undefined;
};

/** Reads a version 2 report, or a version 1 one (no `status`) as status `unknown`. */
export const parseReport = (value: unknown): Report | undefined => {
  if (!isRecord(value)) return undefined;
  const summary = asText(value["summary"]);
  const rows = value["commands"];
  if (summary === undefined || !Array.isArray(rows)) return undefined;
  const body: Body = {
    summary,
    files_changed: asTexts(value["files_changed"]),
    screenshots: asTexts(value["screenshots"]),
    deviations: asTexts(value["deviations"]),
    unverified: asTexts(value["unverified"]),
  };
  const status = value["status"];
  if (status === undefined) {
    const commands = every(rows, legacyCommand);
    return commands === undefined ? undefined : { ...body, status: "unknown", commands };
  }
  if (!isStatus(status)) return undefined;
  const commands = every(rows, check);
  return commands === undefined ? undefined : { ...body, status, commands };
};
