import { appendFile, mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { hasCode, isRecord } from "../core/disk/files.ts";

/** One call `lane_send` made, so adherence is counted from records, never from transcripts. */
export type LedgerRow = {
  readonly op: "lane_send";
  /** Epoch milliseconds. */
  readonly at: number;
  readonly to: string;
  readonly task: string;
  readonly attempt: number;
  /** The `id@version` of every rule the message carried. */
  readonly rules: readonly string[];
  readonly delivered: boolean;
};

export type Ledger = {
  readonly append: (row: LedgerRow) => Promise<void>;
  readonly since: (at: number) => Promise<readonly LedgerRow[]>;
};

const isRow = (value: unknown): value is LedgerRow =>
  isRecord(value) &&
  value["op"] === "lane_send" &&
  typeof value["at"] === "number" &&
  typeof value["to"] === "string" &&
  typeof value["task"] === "string" &&
  typeof value["attempt"] === "number" &&
  Array.isArray(value["rules"]) &&
  value["rules"].every((rule) => typeof rule === "string") &&
  typeof value["delivered"] === "boolean";

// One JSON object per line, appended: a line cut by a crash is skipped, not fatal, since every
// other row still counts.
const rowsOf = (text: string): LedgerRow[] =>
  text.split("\n").flatMap((line) => {
    if (line.trim() === "") return [];
    try {
      const parsed: unknown = JSON.parse(line);
      return isRow(parsed) ? [parsed] : [];
    } catch (error) {
      if (error instanceof SyntaxError) return [];
      throw error;
    }
  });

export const fileLedger = (path: string): Ledger => ({
  append: async (row) => {
    await mkdir(dirname(path), { recursive: true });
    await appendFile(path, `${JSON.stringify(row)}\n`);
  },
  since: async (at) => {
    let text: string;
    try {
      text = await readFile(path, "utf8");
    } catch (error) {
      if (hasCode(error, "ENOENT")) return [];
      throw error;
    }
    return rowsOf(text).filter((row) => row.at >= at);
  },
});
