import type { RequestsSetting } from "../../driver-kit/contract.ts";
import { isRecord } from "../disk/files.ts";

const MAX_ANSWER_MS = 3_600_000;

/** A thread's `requests` setting as thread_create takes it and its record keeps it. */
export const requestsSetting = (value: unknown): RequestsSetting | undefined => {
  if (value === "preset" || value === "wait") return value;
  if (!isRecord(value) || Object.keys(value).length !== 1) return undefined;
  const answer_ms = value["answer_ms"];
  return typeof answer_ms === "number" &&
    Number.isInteger(answer_ms) &&
    answer_ms >= 1 &&
    answer_ms <= MAX_ANSWER_MS
    ? { answer_ms }
    : undefined;
};

export const REQUESTS_TAKES = `"preset", "wait", or { answer_ms } with answer_ms an integer from 1 to ${MAX_ANSWER_MS}`;
