import { expect, test } from "bun:test";
import { HIDDEN, maskText } from "../src/core/redaction/redact.ts";

// A line with a match in every item costs work in proportion to its length, never items times
// matches: a JSON array of 8,000 strings, each holding the value, is masked with bounded work per
// item. Work is counted, never timed: the elements array methods visit, and the characters string
// searches actually scan and slices copy, stopped as soon as either passes a bound linear in the
// line.

const VALUE = "synthetic-match-value-3f";
const ITEMS = 8_000;
const ARRAY_METHODS = [
  "filter",
  "some",
  "map",
  "find",
  "findIndex",
  "every",
  "forEach",
  "reduce",
  "flatMap",
] as const;

type Original = (this: unknown, ...args: unknown[]) => unknown;

const original = (owner: object, method: string): Original => {
  const found: unknown = Reflect.get(owner, method);
  if (typeof found !== "function") throw new Error(`no ${method}`);
  return (self, ...args) => Reflect.apply(found, self, args);
};

// What a string method scanned or copied, from what it found: never the whole string by default.
const scanned = (method: string, text: string, args: unknown[], result: unknown): number => {
  const needle = typeof args[0] === "string" ? args[0] : "";
  const at = typeof args[1] === "number" ? args[1] : undefined;
  switch (method) {
    case "indexOf":
    case "includes": {
      const from = at ?? 0;
      const found = method === "indexOf" ? Number(result) : text.indexOf(needle, from);
      return found === -1 ? text.length - from : found - from + needle.length;
    }
    case "lastIndexOf": {
      const from = at ?? text.length;
      return Number(result) === -1 ? from + 1 : from - Number(result) + needle.length;
    }
    default:
      return typeof result === "string" ? result.length : 0;
  }
};

const counted = <T>(budget: number, run: () => T): T => {
  const patched: [object, string, unknown][] = [];
  let visits = 0;
  let chars = 0;
  const patch = (
    owner: object,
    method: string,
    charge: (self: unknown, args: unknown[], result: unknown) => void,
  ) => {
    const call = original(owner, method);
    patched.push([owner, method, Reflect.get(owner, method)]);
    Reflect.set(owner, method, function (this: unknown, ...args: unknown[]): unknown {
      const result = call(this, ...args);
      charge(this, args, result);
      if (visits > budget || chars > budget) throw new Error(`more than ${budget} units of work`);
      return result;
    });
  };
  for (const method of ARRAY_METHODS) {
    patch(Array.prototype, method, (self) => {
      visits += Array.isArray(self) ? self.length : 0;
    });
  }
  for (const method of ["indexOf", "lastIndexOf", "includes", "slice"]) {
    patch(String.prototype, method, (self, args, result) => {
      chars += scanned(method, String(self), args, result);
    });
  }
  try {
    return run();
  } finally {
    for (const [owner, method, saved] of patched.reverse()) Reflect.set(owner, method, saved);
  }
};

test("a JSON line with a match in each of 8,000 items is masked in work linear in its length", () => {
  const line = JSON.stringify(Array.from({ length: ITEMS }, (_, i) => `${VALUE}-${i}`));

  const result = counted(40 * line.length, () => maskText([VALUE], line));
  const parsed: unknown = JSON.parse(result);

  expect(Array.isArray(parsed) ? parsed.at(-1) : undefined).toBe(`${HIDDEN}-${ITEMS - 1}`);
});
