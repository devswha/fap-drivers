import { asNumber, asText, asTexts, isRecord } from "../core/files.ts";

export const REPORT_SCHEMA = {
  type: "object",
  properties: {
    summary: { type: "string" },
    files_changed: { type: "array", items: { type: "string" } },
    commands: {
      type: "array",
      items: {
        type: "object",
        properties: { command: { type: "string" }, exit_code: { type: "integer" } },
        required: ["command", "exit_code"],
        additionalProperties: false,
      },
    },
    screenshots: { type: "array", items: { type: "string" } },
    deviations: { type: "array", items: { type: "string" } },
    unverified: { type: "array", items: { type: "string" } },
  },
  required: ["summary", "files_changed", "commands", "screenshots", "deviations", "unverified"],
  additionalProperties: false,
} as const;

export type Report = {
  readonly summary: string;
  readonly files_changed: readonly string[];
  readonly commands: readonly { readonly command: string; readonly exit_code: number }[];
  readonly screenshots: readonly string[];
  readonly deviations: readonly string[];
  readonly unverified: readonly string[];
};

export const parseReport = (value: unknown): Report | undefined => {
  if (!isRecord(value)) return undefined;
  const summary = asText(value["summary"]);
  const rows = value["commands"];
  if (summary === undefined || !Array.isArray(rows)) return undefined;
  const commands = rows.flatMap((row) => {
    const command = isRecord(row) ? asText(row["command"]) : undefined;
    const exit_code = isRecord(row) ? asNumber(row["exit_code"]) : undefined;
    return command === undefined || exit_code === undefined ? [] : [{ command, exit_code }];
  });
  if (commands.length !== rows.length) return undefined;
  return {
    summary,
    commands,
    files_changed: asTexts(value["files_changed"]),
    screenshots: asTexts(value["screenshots"]),
    deviations: asTexts(value["deviations"]),
    unverified: asTexts(value["unverified"]),
  };
};
