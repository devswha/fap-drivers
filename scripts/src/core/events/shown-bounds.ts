import { isRecord, type Json } from "../disk/files.ts";
import { escapedText, isShowable, requestText } from "./request-text.ts";

export const META_MAX = 8192;
export const ID_MAX = 256;
export const URL_MAX = 2048;
export const RUN_MAX = 16_384;
export const DEPTH_MAX = 64;
export const REQUEST_MAX = 131_072;

const TOOL_CALL = /^(?:subject\.)?(?:tool_call|toolCall)\./;
const TOOL_CALL_AT = /^(?:subject\.)?(?:tool_call|toolCall)$/;
const ID_PATH =
  /^(?:request_id|turn_id|sessionId|toolCallId|elicitationId|options\[\d+\]\.(?:option_id|optionId)|(?:subject\.)?(?:tool_call\.tool_call_id|toolCall\.toolCallId))$/;
const RUN_PATH =
  /^(?:(?:subject\.)?(?:tool_call\.raw_input|toolCall\.rawInput|tool_call\.raw_output|toolCall\.rawOutput)(?:[.[].*)?|subject\.(?:command|cwd|path|paths(?:\[\d+\])?)|(?:subject\.)?(?:tool_call|toolCall)\.locations\[\d+\]\.path)$/;
const OWN_DATA_PATH =
  /(?:^|[.[])(?:raw_input|rawInput|raw_output|rawOutput|schema|_meta)(?:[.\]]|$)/;
const DISCRIMINATORS = new Set([
  "request_kind",
  "approval_kind",
  "option_kind",
  "kind",
  "type",
  "outcome",
  "status",
  "severity",
  "mode",
]);

export class TooLargeOrDeep extends Error {
  readonly reason: string;
  constructor(path: string, reason: string) {
    super(path);
    this.reason = reason;
  }
}

export const httpUrl = (value: string): boolean => {
  if (
    value.length > URL_MAX ||
    !isShowable(value) ||
    value.includes("\\") ||
    /\s/.test(value) ||
    !/^https?:\/\/[^/?#@]+([/?#]|$)/.test(value)
  )
    return false;
  if (!URL.canParse(value)) return false;
  const { protocol } = new URL(value);
  return protocol === "http:" || protocol === "https:";
};

const pathOf = (base: string, part: string): string => (base === "" ? part : `${base}.${part}`);
const isOwnData = (at: string): boolean => OWN_DATA_PATH.test(at);
const isDiff = (at: string, value: unknown): boolean =>
  TOOL_CALL.test(at) && isRecord(value) && value["type"] === "diff";

export const fitsJson = (value: unknown, limit: number): boolean => {
  try {
    const json = JSON.stringify(value);
    return json !== undefined && json.length <= limit;
  } catch {
    return false;
  }
};

export const walkRequest = (root: unknown, escapeRun: boolean, cleanMeta: boolean): Json => {
  const invalid = (path: string) => new TooLargeOrDeep(path, `${path} has no valid shape`);
  const walk = (value: unknown, at: string, depth: number, within = false): unknown => {
    if (depth > DEPTH_MAX) {
      const path = at === "" ? "request" : at;
      throw new TooLargeOrDeep(path, `too deep to show: ${path} exceeds DEPTH_MAX (${DEPTH_MAX})`);
    }
    if (isRecord(value) && !isOwnData(at)) {
      for (const [name, inner] of Object.entries(value)) {
        if (
          DISCRIMINATORS.has(name) &&
          typeof inner === "string" &&
          (inner === "" || !isShowable(inner))
        )
          throw invalid(pathOf(at, name));
      }
    }
    const runs = within || RUN_PATH.test(at) || isDiff(at, value);
    if (!isOwnData(at) && ID_PATH.test(at)) {
      if (typeof value !== "string" || value === "" || value.length > ID_MAX || !isShowable(value))
        throw invalid(at);
      return value;
    }
    if (at === "url") {
      if (typeof value !== "string" || !httpUrl(value)) throw invalid(at);
      return value;
    }
    if (typeof value === "string") {
      if (!runs) {
        const inMeta = !cleanMeta && isOwnData(at) && /(?:^|\.)_meta(?:\.|$|\[)/.test(at);
        return inMeta ? value : (requestText(value) ?? "");
      }
      const escaped = escapedText(value);
      if (escaped.length > RUN_MAX)
        throw new TooLargeOrDeep(
          at,
          `too large to show: ${at} is ${escaped.length} characters escaped, over RUN_MAX (${RUN_MAX})`,
        );
      return escapeRun ? escaped : value;
    }
    if (Array.isArray(value))
      return value.map((item, idx) => walk(item, `${at}[${idx}]`, depth + 1, runs));
    if (isRecord(value)) {
      const out: Record<string, unknown> = {};
      const executes = TOOL_CALL_AT.test(at) && value["kind"] === "execute";
      for (const [name, item] of Object.entries(value)) {
        if (item === undefined) continue;
        const inMeta = !cleanMeta && /(?:^|\.)_meta(?:\.|$|\[)/.test(at);
        const cleanKey = runs ? escapedText(name) : inMeta ? name : (requestText(name) ?? "");
        const path = pathOf(at, cleanKey);
        if (!runs && !inMeta && cleanKey !== name) throw invalid(path);
        if (cleanKey === "_meta") {
          if (!isRecord(item) || !fitsJson(item, META_MAX)) continue;
          const cleaned = walk(item, path, depth + 1, false);
          if (isRecord(cleaned) && fitsJson(cleaned, META_MAX)) out[cleanKey] = cleaned;
          continue;
        }
        if (runs && cleanKey.length > RUN_MAX)
          throw new TooLargeOrDeep(
            path,
            `too large to show: ${path} key is over RUN_MAX (${RUN_MAX})`,
          );
        const key = escapeRun ? cleanKey : name;
        const command = executes && cleanKey === "title";
        const child = walk(item, path, depth + 1, runs || command);
        if (child !== undefined) out[key] = child;
      }
      return out;
    }
    return value;
  };
  const walked = walk(root, "", 0);
  return isRecord(walked) ? walked : {};
};
