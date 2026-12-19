import { expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "fixtures");
const WIRE = join(ROOT, "wire");
const HELP = join(ROOT, "help");

type Json = Readonly<Record<string, unknown>>;

const isRecord = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const names = (dir: string, suffix: string): string[] =>
  readdirSync(dir)
    .filter((name) => name.endsWith(suffix))
    .sort();

const text = (path: string): Promise<string> => Bun.file(path).text();

const frames = async (name: string): Promise<Json[]> =>
  (await text(join(WIRE, name)))
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line): unknown => JSON.parse(line))
    .filter(isRecord);

const document = async (name: string): Promise<unknown> => JSON.parse(await text(join(WIRE, name)));

// Recorded wire is committed, so nothing that names a person, a machine, a gateway or the folder
// a recording was made in may survive in it.
const PRIVATE = [
  /\/Users\//,
  /\/home\/(?!user\b)/,
  /\/var\/folders/,
  /var-folders/,
  /tmp\.[A-Za-z0-9]{8}/,
  /[\w.+-]+@(?!example\.com)[\w-]+\.(com|ai|dev|io)\b/,
  /mengmota|newyork|seoul/i,
  /\bsk-[A-Za-z0-9]{12,}/,
];

test("every recorded line of a .ndjson fixture is one JSON object", async () => {
  for (const name of names(WIRE, ".ndjson")) {
    const raw = (await text(join(WIRE, name))).split("\n").filter((line) => line.trim() !== "");
    expect({ name, objects: (await frames(name)).length }).toEqual({ name, objects: raw.length });
  }
});

test("every .json fixture is one JSON document", async () => {
  for (const name of names(WIRE, ".json")) {
    expect({ name, parsed: (await document(name)) !== undefined }).toEqual({ name, parsed: true });
  }
});

test("a recording of a harness that reads its prompt on stdin holds what the client wrote", async () => {
  for (const name of ["agy-first.ndjson", "omo-rpc-first.ndjson", "omp-rpc-first.ndjson"]) {
    const sent = (await frames(name)).filter((frame) => isRecord(frame["__sent"]));
    expect({ name, sent: sent.length > 0 }).toEqual({ name, sent: true });
  }
});

test("the relay recordings are one session from open to close", async () => {
  const opened = await document("relay-open.json");
  const thread = isRecord(opened) ? opened["thread"] : undefined;
  const stateIn = async (name: string): Promise<unknown> => {
    const listed = await document(name);
    const rows = isRecord(listed) && Array.isArray(listed["rows"]) ? listed["rows"] : [];
    return rows.filter(isRecord).find((row) => row["durable_id"] === thread)?.["state"];
  };
  const transcript = await document("relay-read.json");
  const items =
    isRecord(transcript) && Array.isArray(transcript["items"]) ? transcript["items"] : [];
  const roles = items.filter(isRecord).map((item) => item["role"]);

  expect(typeof thread).toBe("string");
  expect(await stateIn("relay-sessions-running.json")).toBe("running");
  expect(await stateIn("relay-sessions-idle.json")).toBe("idle");
  expect(roles.lastIndexOf("assistant")).toBeGreaterThan(roles.indexOf("user"));
  expect(roles.indexOf("user")).toBeGreaterThanOrEqual(0);
});

test("no fixture names a person, a machine, a gateway or the folder it was recorded in", async () => {
  const files = [
    ...readdirSync(WIRE).map((name) => join(WIRE, name)),
    ...readdirSync(HELP).map((name) => join(HELP, name)),
  ];
  const hits: string[] = [];
  for (const path of files) {
    const content = await text(path);
    for (const pattern of PRIVATE) {
      const found = pattern.exec(content);
      if (found !== null) hits.push(`${path}: ${found[0]}`);
    }
  }
  expect(hits).toEqual([]);
});
