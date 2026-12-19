import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join, relative } from "node:path";
import { connect, type Harness } from "../sdk.ts";
import { importAgy, type AgyLiveness, type ImportReport } from "../src/core/create/import-agy.ts";
import { ok, quiet, quietAll, testEnv } from "./support/client.ts";
import { makeRig, type Rig } from "./support/rig.ts";

const FIXTURE = join(import.meta.dir, "fixtures", "agy-store");
const FAKE_AGY = join(import.meta.dir, "support", "fake-agy.ts");
const CONVERSATION = "00000000-0000-4000-8000-000000000001";
const OPEN = "01a20000-0000-7000-8000-0000000000a1";
const CLOSED = "01a20000-0000-7000-8000-0000000000a2";
const RUNNING = "01a20000-0000-7000-8000-0000000000a3";

// The fixture's runner lock names pid 4300; the test decides whether that runner lives.
const runnerLives = (alive: boolean): AgyLiveness => ({
  alive: (pid) => alive && pid === 4300,
  startedAt: () => Promise.resolve(undefined),
  now: () => Date.parse("2026-11-20T12:00:05.000Z"),
});

let rig: Rig;
let client: Harness;
let from: string;
let to: string;

beforeEach(() => {
  rig = makeRig();
  client = connect({ env: testEnv(rig), home: rig.base, bins: { agy: FAKE_AGY } });
  from = join(rig.base, "omo-agy");
  to = join(rig.base, "state");
  cpSync(FIXTURE, from, { recursive: true });
});

afterEach(async () => {
  await quietAll(client);
  rig.dispose();
});

const run = (options: { readonly dry_run?: boolean; readonly alive?: boolean }) =>
  importAgy({
    from,
    to,
    binary: FAKE_AGY,
    dry_run: options.dry_run ?? false,
    liveness: runnerLives(options.alive ?? true),
  });

const kinds = (report: ImportReport) =>
  Object.fromEntries(report.outcomes.map((outcome) => [outcome.thread, outcome.kind]));

const snapshot = (root: string): Record<string, string> =>
  Object.fromEntries(
    readdirSync(root, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => {
        const path = join(entry.parentPath, entry.name);
        return [relative(root, path), readFileSync(path, "utf8")];
      }),
  );

const layout = (root: string): string[] =>
  readdirSync(root, { recursive: true, withFileTypes: true })
    .map((entry) => {
      const kind = entry.isSymbolicLink() ? "link" : entry.isDirectory() ? "dir" : "file";
      return `${relative(root, join(entry.parentPath, entry.name))} ${kind}`;
    })
    .sort();

/** Moves the source's threads (or one thread) into the target's staging and links it back. */
const linkIntoStaging = (entry: string): void => {
  const staged = join(to, "import-agy", entry === "threads" ? "" : entry);
  mkdirSync(join(to, "import-agy"), { recursive: true });
  const source = join(from, "threads", entry === "threads" ? "" : entry);
  if (entry === "threads") rmSync(staged, { recursive: true });
  renameSync(source, staged);
  symlinkSync(staged, source);
};

const OVERLAPS: ReadonlyArray<readonly [string, () => string]> = [
  ["inside the source", () => join(from, "store")],
  ["in a source folder whose name starts with two dots", () => join(from, "..archive")],
  [
    "whose threads folder links into the source",
    () => {
      const elsewhere = join(rig.base, "elsewhere");
      mkdirSync(elsewhere);
      symlinkSync(join(from, "threads"), join(elsewhere, "threads"));
      return elsewhere;
    },
  ],
  [
    "whose staging the source threads folder links into",
    () => {
      linkIntoStaging("threads");
      return to;
    },
  ],
];

test("an imported thread shows its old transcript and a send resumes the same agy conversation", async () => {
  const record = join(from, "threads", OPEN, "thread.json");
  const cwd = join(rig.base, "site");
  mkdirSync(cwd);
  writeFileSync(record, JSON.stringify({ ...JSON.parse(readFileSync(record, "utf8")), cwd }));
  const source = snapshot(from);

  await run({});
  const read = ok(await client.thread_read({ thread: OPEN, all_scope: true }));
  ok(
    await client.thread_send({
      thread: OPEN,
      message: "Which word did I ask you to remember?",
      all_scope: true,
    }),
  );
  await quiet(client, OPEN);
  const after = ok(await client.thread_read({ thread: OPEN, all_scope: true }));
  const launch = rig.fake().findLast((line) => line.kind === "launch");

  expect(read.thread).toMatchObject({ name: "landing-hero", alias: "hero", harness: "agy" });
  expect(read.items.map(({ role, content }) => ({ role, content }))).toEqual([
    { role: "user", content: "Remember the word BANANA. Reply with exactly: pong" },
    { role: "assistant", content: "pong\n" },
  ]);
  expect(read.turn).toMatchObject({
    turn_id: "t0001",
    status: "success",
    response: "pong\n",
    summary: "remember a word",
  });
  expect(launch?.argv[launch.argv.indexOf("--conversation") + 1]).toBe(CONVERSATION);
  expect(after.turn).toMatchObject({ turn_id: "t0002", status: "success", response: "BANANA\n" });
  expect(snapshot(from)).toEqual(source);
});

test("a dry run writes nothing and counts every thread not yet imported", async () => {
  mkdirSync(join(to, "import-agy"), { recursive: true });

  const report = await run({ dry_run: true });

  expect(kinds(report)).toEqual({
    [OPEN]: "would_import",
    [CLOSED]: "would_import",
    [RUNNING]: "refused",
  });
  expect(report.left).toBe(3);
  expect(readdirSync(to)).toEqual(["import-agy"]);
  expect(readdirSync(join(to, "import-agy"))).toEqual([]);
});

test.each(OVERLAPS)("a target %s is refused and nothing is written", async (_case, target) => {
  const overlapping = target();
  const files = snapshot(rig.base);
  const entries = layout(rig.base);

  const refused: unknown = await importAgy({
    from,
    to: overlapping,
    binary: FAKE_AGY,
    dry_run: false,
  }).then(
    () => undefined,
    (error: unknown) => error,
  );

  expect(refused).toMatchObject({ body: { code: "invalid_arguments" } });
  expect(snapshot(rig.base)).toEqual(files);
  expect(layout(rig.base)).toEqual(entries);
});

test("a thread folder that links into the staging is refused and keeps its files", async () => {
  linkIntoStaging(OPEN);
  const kept = snapshot(join(to, "import-agy", OPEN));

  const report = await run({});

  expect(kinds(report)[OPEN]).toBe("refused");
  expect(kinds(report)[CLOSED]).toBe("imported");
  expect(snapshot(join(to, "import-agy", OPEN))).toEqual(kept);
});

test("a relative target is stored as absolute paths", async () => {
  await importAgy({
    from,
    to: relative(process.cwd(), to),
    binary: FAKE_AGY,
    dry_run: false,
    liveness: runnerLives(true),
  });
  const record: unknown = JSON.parse(
    readFileSync(join(to, "threads", CLOSED, "thread.json"), "utf8"),
  );

  expect(record).toMatchObject({
    json_schema_path: join(to, "threads", CLOSED, "schema.json"),
  });
});

test("a second run leaves imported threads untouched and refuses a thread whose runner lives", async () => {
  const first = await run({});
  const written = snapshot(to);

  const second = await run({});

  expect(kinds(first)).toEqual({ [OPEN]: "imported", [CLOSED]: "imported", [RUNNING]: "refused" });
  expect(kinds(second)).toEqual({
    [OPEN]: "already_imported",
    [CLOSED]: "already_imported",
    [RUNNING]: "refused",
  });
  expect(second.left).toBe(1);
  expect(snapshot(to)).toEqual(written);
  expect(written[`threads/${CLOSED}/schema.json`]).toBe(
    readFileSync(join(from, "threads", CLOSED, "schema.json"), "utf8"),
  );
});

test("a turn its dead runner left unfinished imports as lost, an unclaimed one is refused", async () => {
  const lost = await run({ alive: false });
  const read = ok(await client.thread_read({ thread: RUNNING, all_scope: true }));
  rmSync(join(to, "threads", RUNNING), { recursive: true });
  rmSync(join(from, "threads", RUNNING, "turns", "t0001", "claim.json"));

  const queued = await run({ alive: false });

  expect(kinds(lost)[RUNNING]).toBe("imported");
  expect(read.turn).toMatchObject({ turn_id: "t0001", status: "lost" });
  expect(kinds(queued)[RUNNING]).toBe("refused");
});

test("a name an open thread already holds is reported and nothing is written for it", async () => {
  const holder = ok(await client.thread_create({ harness: "agy", name: "landing-hero" })).thread;

  const report = await run({});

  expect(kinds(report)[OPEN]).toBe("clash");
  expect(kinds(report)[CLOSED]).toBe("imported");
  expect(existsSync(join(to, "threads", OPEN))).toBe(false);
  expect(holder.name).toBe("landing-hero");
});
