import { isRecord } from "../disk/files.ts";
export type Check = (input: unknown) => boolean;
export const text: Check = (v) => typeof v === "string";
export const bool: Check = (v) => typeof v === "boolean";
export const nil: Check = (v) => v === null;
export const anything: Check = (v) => v !== undefined;
export const optional =
  (check: Check): Check =>
  (v) =>
    v === undefined || check(v);
export const either =
  (...choices: Check[]): Check =>
  (v) =>
    choices.some((check) => check(v));
export const array =
  (item: Check): Check =>
  (v) =>
    Array.isArray(v) && v.every(item);
export const map =
  (item: Check): Check =>
  (v) =>
    isRecord(v) && Object.values(v).every(item);
export const fields = (shape: Record<string, Check>): Check => {
  const entries = Object.entries(shape);
  return (v) => isRecord(v) && entries.every(([key, test]) => test(v[key]));
};
