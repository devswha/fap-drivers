import { expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { harness } from "../sdk.ts";

const ROOT = join(import.meta.dir, "..", "..");
const SKILL = join(ROOT, "SKILL.md");
const REFERENCES = join(ROOT, "references");

const documents = (): string[] => [
  SKILL,
  ...(existsSync(REFERENCES)
    ? readdirSync(REFERENCES)
        .filter((name) => name.endsWith(".md"))
        .sort()
        .map((name) => join(REFERENCES, name))
    : []),
];

/** The names of a document's `harness.<name>(` calls, then its `thread_<name>` tokens. */
const namesIn = (text: string): string[] => [
  ...[...text.matchAll(/\bharness\.([A-Za-z_$][\w$]*)\(/g)].map((match) => match[1] ?? ""),
  ...[...text.matchAll(/\bthread_[a-z_]+/g)].map((match) => match[0]),
];

test("the parser collects harness calls and thread names, and only those", () => {
  const text =
    "harness.thread_fly( then harness.device(name) and thread_list, not harness.here or thread_";

  const names = namesIn(text);

  expect(names).toEqual(["thread_fly", "device", "thread_fly", "thread_list"]);
});

// Only a checkout holds SKILL.md and references/; a copy of scripts/ alone has no document.
test.skipIf(!existsSync(SKILL))(
  "every harness call and thread name in SKILL.md and references/ is a key of the SDK client",
  () => {
    const known = new Set(Object.keys(harness));

    const unknown = documents().flatMap((path) =>
      namesIn(readFileSync(path, "utf8"))
        .filter((name) => !known.has(name))
        .map((name) => `${relative(ROOT, path)}: ${name}`),
    );

    expect(unknown).toEqual([]);
  },
);
