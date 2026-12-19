import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { connect, REPORT_SCHEMA, type Harness } from "../sdk.ts";
import { isRecord, readJson, writeJson } from "../src/core/disk/files.ts";
import { ThreadId } from "../src/core/primitives/ids.ts";
import { threadPath } from "../src/core/thread-store/store.ts";
import { strictSchemaProblem } from "../src/core/content/strict-schema.ts";
import { ok, quiet, quietAll, testEnv } from "./support/client.ts";
import { makeRig, type Rig } from "./support/rig.ts";

const FAKE = join(import.meta.dir, "support", "fake-codex-app-server.ts");
const FAKE_AGY = join(import.meta.dir, "support", "fake-agy.ts");
const FAKE_EXEC = join(import.meta.dir, "support", "fake-codex.ts");

// Open at the item of `rows`, as a hand-written schema often is.
const OPEN = {
  type: "object",
  properties: {
    rows: {
      type: "array",
      items: { type: "object", properties: { id: { type: "string" }, n: { type: "integer" } } },
    },
  },
  required: ["rows"],
  additionalProperties: false,
} as const;

const STRICT = {
  type: "object",
  properties: {
    answer: { anyOf: [{ type: "string" }, { type: "null" }] },
    rows: {
      type: "array",
      items: {
        type: "object",
        properties: { id: { type: "string" } },
        required: ["id"],
        additionalProperties: false,
      },
    },
  },
  required: ["answer", "rows"],
  additionalProperties: false,
} as const;

let rig: Rig;
let client: Harness;

beforeEach(() => {
  rig = makeRig();
  client = connect({ env: testEnv(rig), home: rig.base, bins: { codex: FAKE, agy: FAKE_AGY } });
});

afterEach(async () => {
  rig.release();
  await quietAll(client);
  rig.dispose();
});

const threads = (): string[] =>
  existsSync(join(rig.base, "state", "threads"))
    ? readdirSync(join(rig.base, "state", "threads"))
    : [];
const schemaFile = (thread: string): string =>
  join(threadPath(join(rig.base, "state"), ThreadId(thread)), "schema.json");
// The outputSchema of every turn/start the fake server was sent.
const sentSchemas = (): unknown[] =>
  rig
    .fake()
    .flatMap((line) => (line.kind === "stdin" ? [line.text] : []))
    .map((text): unknown => JSON.parse(text))
    .flatMap((frame) =>
      isRecord(frame) && frame["method"] === "turn/start" && isRecord(frame["params"])
        ? [frame["params"]["outputSchema"]]
        : [],
    );

test("the shipped REPORT_SCHEMA is strict, so a strict codex surface takes it", async () => {
  const made = await client.thread_create({
    harness: "codex",
    surface: "app-server-own",
    json_schema: REPORT_SCHEMA,
  });

  expect(strictSchemaProblem(REPORT_SCHEMA)).toBeUndefined();
  expect(made.kind).toBe("ok");
});

test("a schema strict output would refuse is refused at create and at send, before anything exists", async () => {
  const refused = await client.thread_create({
    harness: "codex",
    surface: "app-server-own",
    prompt: "go",
    json_schema: OPEN,
  });
  const created = threads();
  // A thread recorded before create checked schemas: its stored schema is the open one.
  const { thread } = ok(
    await client.thread_create({
      harness: "codex",
      surface: "app-server-own",
      json_schema: STRICT,
    }),
  ).thread;
  writeFileSync(schemaFile(thread), JSON.stringify(OPEN));
  const unsent = await client.thread_send({ thread, message: "go" });
  const read = ok(await client.thread_read({ thread }));
  // agy enforces no strict rule, so the same schema still runs there.
  const agy = await client.thread_create({ harness: "agy", json_schema: OPEN });

  const details = {
    reason: "schema_not_strict",
    path: "$.properties.rows.items",
    needs: { additionalProperties: false, required: ["id", "n"] },
  };
  for (const result of [refused, unsent]) {
    expect(result).toMatchObject({
      kind: "error",
      error: { code: "invalid_arguments", details, next_action: expect.any(String) },
    });
  }
  expect(created).toEqual([]);
  expect(read.turn).toBeUndefined();
  expect(sentSchemas()).toEqual([]);
  expect(agy.kind).toBe("ok");
});

test("exec refuses a schema strict output would refuse at create and at send, and launches nothing", async () => {
  const exec = connect({ env: testEnv(rig), home: rig.base, bins: { codex: FAKE_EXEC } });
  const refused = await exec.thread_create({
    harness: "codex",
    surface: "exec",
    prompt: "go",
    json_schema: OPEN,
  });
  const created = threads();
  const { thread } = ok(
    await exec.thread_create({ harness: "codex", surface: "exec", json_schema: STRICT }),
  ).thread;
  writeFileSync(schemaFile(thread), JSON.stringify(OPEN));
  const unsent = await exec.thread_send({ thread, message: "go" });
  const read = ok(await exec.thread_read({ thread }));

  const details = {
    reason: "schema_not_strict",
    path: "$.properties.rows.items",
    needs: { additionalProperties: false, required: ["id", "n"] },
  };
  for (const result of [refused, unsent]) {
    expect(result).toMatchObject({
      kind: "error",
      error: { code: "invalid_arguments", details, next_action: expect.any(String) },
    });
  }
  expect(read.thread.surface).toBe("exec");
  expect(created).toEqual([]);
  expect(read.turn).toBeUndefined();
  expect(rig.fake().filter((line) => line.kind === "launch")).toEqual([]);
});

// agy has no strict_schema, app-server-own has it: neither refuses a send over a stored schema it
// cannot parse or read, so the turn is queued and the runner settles it as an error, as before the
// check.
const corrupt = (thread: string) => writeFileSync(schemaFile(thread), "{");
const unreadable = (thread: string) => {
  rmSync(schemaFile(thread));
  mkdirSync(schemaFile(thread));
};
test.each([
  ["agy", "corrupt", { harness: "agy" }, corrupt],
  ["codex app-server-own", "corrupt", { harness: "codex", surface: "app-server-own" }, corrupt],
  [
    "codex app-server-own",
    "unreadable",
    { harness: "codex", surface: "app-server-own" },
    unreadable,
  ],
] as const)(
  "a send on %s over a stored schema that is %s queues its turn for the runner to settle",
  async (_, _how, target, spoil) => {
    const { thread } = ok(await client.thread_create({ ...target, json_schema: STRICT })).thread;
    spoil(thread);
    const sent = await client.thread_send({ thread, message: "go" });
    await quiet(client, thread);
    const read = ok(await client.thread_read({ thread }));

    expect(sent.kind).toBe("ok");
    expect(read.turn).toMatchObject({ status: "error" });
    expect(sentSchemas()).toEqual([]);
  },
  60_000,
);

test("a send over a stored schema path the system cannot take as one fails, and queues no turn", async () => {
  const { thread } = ok(
    await client.thread_create({
      harness: "codex",
      surface: "app-server-own",
      json_schema: STRICT,
    }),
  ).thread;
  const record = join(threadPath(join(rig.base, "state"), ThreadId(thread)), "thread.json");
  await writeJson(record, { ...(await readJson(record)), json_schema_path: "schema\u0000.json" });

  const sent = await client.thread_send({ thread, message: "go" }).then(
    (answer) => answer.kind,
    (error: unknown) => (error instanceof TypeError ? "TypeError" : error),
  );
  const read = ok(await client.thread_read({ thread }));

  expect({ sent, turn: read.turn }).toEqual({ sent: "TypeError", turn: undefined });
});

test("a strict caller schema reaches codex's turn/start unchanged", async () => {
  const { thread } = ok(
    await client.thread_create({
      harness: "codex",
      surface: "app-server-own",
      prompt: "go",
      json_schema: STRICT,
    }),
  ).thread;
  await quiet(client, thread);

  expect(sentSchemas()).toEqual([STRICT]);
  expect(JSON.parse(readFileSync(schemaFile(thread), "utf8"))).toEqual(STRICT);
}, 60_000);
