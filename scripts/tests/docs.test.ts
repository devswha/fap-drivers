import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { rows } from "../coverage/t3code-rows.ts";
import { harness, op_list } from "../sdk.ts";
import { isRecord, type Json } from "../src/core/disk/files.ts";
import { Refusal } from "../src/core/primitives/result.ts";
import { opOf } from "../src/ops/index.ts";
import { parseInput } from "../src/ops/parse.ts";
import { differences } from "../tools/render-reference.ts";
import type { Schema } from "../vendor/surface/index.ts";

const ROOT = join(import.meta.dir, "..", "..");
const SKILL = join(ROOT, "SKILL.md");
const REFERENCES = join(ROOT, "references");
const T3CODE = join(REFERENCES, "coverage-t3code.md");

// The t3code table names calls the design specifies and no SDK answers yet, each on a row that
// says it waits (spec) or is planned; those names, and only there, are no claim of a call.
const DESIGNED = new Set(
  rows.flatMap(({ verdict }) =>
    verdict.kind === "spec" ? verdict.waits : verdict.kind === "planned" ? [verdict.call] : [],
  ),
);

// A checkout without SKILL.md or references/ fails the tests that read them: nothing is skipped.
const documents = (): string[] => [
  SKILL,
  ...readdirSync(REFERENCES)
    .filter((name) => name.endsWith(".md"))
    .sort()
    .map((name) => join(REFERENCES, name)),
];

/** The names of a document's `harness.<name>(` calls, then its `thread_<name>` tokens. */
const namesIn = (text: string): string[] => [
  ...[...text.matchAll(/\bharness\.([A-Za-z_$][\w$]*)\(/g)].map((match) => match[1] ?? ""),
  ...[...text.matchAll(/\bthread_[a-z_]+/g)].map((match) => match[0]),
];

// Calls `step` on each character of `text` from `from` on that lies outside quotes, with the
// bracket depth before it, and stops at the first one it answers true for.
const walk = (
  text: string,
  from: number,
  step: (char: string, at: number, depth: number) => boolean,
): number | undefined => {
  let depth = 0;
  let quote: string | undefined;
  for (let at = from; at < text.length; at += 1) {
    const char = text.charAt(at);
    if (quote !== undefined) {
      if (char === "\\") at += 1;
      else if (char === quote) quote = undefined;
    } else if (step(char, at, depth)) return at;
    else if ("\"'`".includes(char)) quote = char;
    else if ("([{".includes(char)) depth += 1;
    else if (")]}".includes(char)) depth -= 1;
  }
  return undefined;
};

const argumentsOf = (text: string, open: number): string | undefined => {
  const close = walk(text, open, (char, _at, depth) => depth === 1 && ")]}".includes(char));
  return close === undefined ? undefined : text.slice(open + 1, close);
};

const entriesOf = (body: string): string[] => {
  const cuts: number[] = [];
  walk(body, 0, (char, at, depth) => {
    if (char === "," && depth === 0) cuts.push(at);
    return false;
  });
  return [-1, ...cuts]
    .map((cut, index) => body.slice(cut + 1, cuts[index] ?? body.length).trim())
    .filter((entry) => entry !== "");
};

// `name`, `name?` (a signature's optional parameter) or `name: value`.
const ENTRY = /^(?<name>[A-Za-z_$][\w$]*|"[^"]*"|'[^']*')\??(?:\s*:\s*(?<value>[\s\S]+))?$/;

// A value the sample spells out, or undefined for one it leaves to the reader (a name, a call).
const literal = (text: string): { readonly value: unknown } | undefined => {
  if (/^\d[\d_]*$/.test(text)) return { value: Number(text.replaceAll("_", "")) };
  try {
    return { value: Bun.JSON5.parse(text) };
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
};

const FILLS: Readonly<Record<string, unknown>> = {
  string: "x",
  number: 1,
  integer: 1,
  boolean: true,
  array: [],
};

const fill = (schema: Json): unknown => {
  const values = schema["enum"];
  if (Array.isArray(values)) return values[0];
  const branches = schema["anyOf"] ?? schema["oneOf"];
  const first: unknown = Array.isArray(branches) ? branches[0] : undefined;
  if (isRecord(first)) return fill(first);
  return FILLS[String(schema["type"])] ?? {};
};

/**
 * What each `thread_<name>({ ... })` of a text gets wrong, read as its op's input: the values it
 * spells out as they are, every other one filled with a value its field takes.
 */
const problemsIn = (text: string): string[] =>
  [...text.matchAll(/\bthread_[a-z_]+\(/g)].flatMap((match) => {
    const name = match[0].slice(0, -1);
    const args = argumentsOf(text, match.index + name.length);
    if (args === undefined) return [`${name}(: no closing parenthesis`];
    const sample = `${name}(${args})`;
    const body = args.trim();
    // An argument that is a name (`thread_create(params)`) states no parameter.
    if (body !== "" && !body.startsWith("{")) return [];
    const op = opOf(name);
    if (op === undefined) return [`${sample}: no call is named ${name}`];
    if (body !== "" && !body.endsWith("}")) return [`${sample}: more than one argument`];
    const input: Schema<object> = op.input;
    const declared = isRecord(input.json["properties"]) ? input.json["properties"] : {};
    const json: Record<string, unknown> = {};
    for (const entry of entriesOf(body.slice(1, -1))) {
      const parts = ENTRY.exec(entry)?.groups;
      if (parts === undefined) return [`${sample}: ${entry} is not a parameter`];
      const key = (parts["name"] ?? "").replace(/^["']|["']$/g, "");
      const given = parts["value"] === undefined ? undefined : literal(parts["value"].trim());
      const field = declared[key];
      json[key] = given !== undefined ? given.value : isRecord(field) ? fill(field) : "x";
    }
    try {
      parseInput(input, json);
      return [];
    } catch (error) {
      if (error instanceof Refusal) return [`${sample}: ${error.body.message}`];
      throw error;
    }
  });

test("the parser collects harness calls and thread names, and only those", () => {
  const text =
    "harness.thread_fly( then harness.device(name) and thread_list, not harness.here or thread_";

  const names = namesIn(text);

  expect(names).toEqual(["thread_fly", "device", "thread_fly", "thread_list"]);
});

test("a thread_*( sample is read as its op's input: an unknown name or a wrong value is a problem", () => {
  const text = [
    'harness.thread_send({ thread: "t", message: brief({ goal: "a, b" }) })',
    "`thread_read({ thread, max_items? })` and `thread_create(params)`",
    'thread_send({ thread, message, delivery: "loud" })',
  ].join("\n");

  const problems = problemsIn(text);

  expect(problems).toEqual([
    "thread_read({ thread, max_items? }): Unknown parameter: max_items.",
    'thread_send({ thread, message, delivery: "loud" }): delivery must be one of auto, steer, follow_up.',
  ]);
});

test("every harness call and thread name in SKILL.md and references/ is a key of the SDK client or a registered call", () => {
  const known = new Set([...Object.keys(harness), ...op_list().map((op) => op.name)]);

  const unknown = documents().flatMap((path) =>
    namesIn(readFileSync(path, "utf8"))
      .filter((name) => !known.has(name) && !(path === T3CODE && DESIGNED.has(name)))
      .map((name) => `${relative(ROOT, path)}: ${name}`),
  );

  expect(unknown).toEqual([]);
});

test("every thread_*( sample in SKILL.md and references/ parses against its op's schema", () => {
  const problems = documents().flatMap((path) =>
    problemsIn(readFileSync(path, "utf8")).map((problem) => `${relative(ROOT, path)}: ${problem}`),
  );

  expect(problems).toEqual([]);
});

test("the call table of references/sdk.md is the one op_list() renders", () => {
  expect(differences()).toEqual([]);
});
