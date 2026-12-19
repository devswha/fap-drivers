import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { op_list } from "../sdk.ts";
import { isRecord, type Json } from "../src/core/disk/files.ts";
import { ok, quietAll } from "./support/client.ts";
import { makeReach, type Reach } from "./support/reach.ts";
import { makeRig, type Rig } from "./support/rig.ts";
import { unknownHost } from "./support/unknown-host.ts";

const CLI = join(import.meta.dir, "..", "cli.ts");

let rig: Rig;
let reach: Reach;

beforeEach(() => {
  rig = makeRig();
  reach = makeReach(rig, "ssh");
});

afterEach(async () => {
  rig.release();
  await quietAll(reach.there);
  await quietAll(reach.client());
  rig.dispose();
});

// The command line as a person types it on this machine; the far home is the other machine.
const cli = async (args: readonly string[], input = "", env = reach.env) => {
  const child = Bun.spawn([process.execPath, CLI, ...args], {
    env,
    stdin: new Blob([input]),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { stdout, stderr, code };
};

const answer = async (args: readonly string[]): Promise<Json> => {
  const { stdout, stderr, code } = await cli(args);
  expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
  const parsed: unknown = JSON.parse(stdout);
  if (!isRecord(parsed)) throw new Error(`expected an object, got ${stdout}`);
  return parsed;
};

const threadOf = (created: Json): string => {
  const thread = created["thread"];
  const id = isRecord(thread) ? thread["thread"] : undefined;
  if (typeof id !== "string") throw new Error(`no thread id in ${JSON.stringify(created)}`);
  return id;
};

test("--device runs each thread verb on that machine: create, a message from stdin, read, close", async () => {
  const created = await answer([
    ...["thread", "create", "--device", "far-box", "--harness", "echo", "--prompt", "hi"],
    ...["--wait", "--json"],
  ]);
  const thread = threadOf(created);
  const kept = ok(await reach.there.thread_read({ thread, all_scope: true })).thread;

  const sent = await cli(
    ["thread", "send", "--device", "far-box", "--thread", thread, "--message", "-", "--wait"],
    "second",
  );
  const read = await answer(["thread", "read", "--device", "far-box", "--thread", thread]);
  const qualified = await answer(["thread", "read", "--thread", `far-box/${thread}`]);
  const closed = await answer(["thread", "close", "--device", "far-box", "--thread", thread]);

  expect(created).toMatchObject({
    kind: "ok",
    device: "far-box",
    turn: { turn_id: "t0001", status: "success", response: "echo: hi" },
  });
  expect(kept).toMatchObject({ thread, harness: "echo" });
  expect({ stdout: sent.stdout, code: sent.code }).toEqual({ stdout: "echo: second\n", code: 0 });
  const turn = { turn_id: "t0002", status: "success", response: "echo: second" };
  expect(read).toMatchObject({ kind: "ok", device: "far-box", turn });
  expect(qualified).toMatchObject({ kind: "ok", device: "far-box", turn });
  expect(closed).toMatchObject({ kind: "ok", device: "far-box", closed: true });
}, 60_000);

test("send --wait reads its turn on the machine --device names, for a thread made there", async () => {
  const thread = ok(await reach.there.thread_create({ harness: "echo" })).thread.thread;

  const sent = await cli(
    ["thread", "send", "--device", "far-box", "--thread", thread, "--message", "-", "--wait"],
    "afar",
  );

  expect({ stdout: sent.stdout, code: sent.code }).toEqual({ stdout: "echo: afar\n", code: 0 });
}, 60_000);

test("--help of every thread verb, install, harnesses and models lists --device", async () => {
  const verbs = op_list().flatMap(({ name, internal }) =>
    !internal && name.startsWith("thread_")
      ? [["thread", name.slice("thread_".length).replaceAll("_", "-")]]
      : [],
  );

  const unlisted = await Promise.all(
    [...verbs, ["install"], ["harnesses"], ["models"]].map(async (words) => {
      const { stdout, code } = await cli([...words, "--help"]);
      return code === 0 && /^ {2}--device </m.test(stdout) ? [] : [words.join(" ")];
    }),
  );

  expect(verbs.length).toBeGreaterThan(0);
  expect(unlisted.flat()).toEqual([]);
});

test("harnesses and models take --device and answer for that machine", async () => {
  const echo = JSON.stringify(join(import.meta.dir, "support", "echo-driver.ts"));
  const drivers = join(reach.far, ".config", "fap-drivers", "drivers");
  mkdirSync(drivers, { recursive: true });
  writeFileSync(
    join(drivers, "far-listed.ts"),
    [
      `import { driver as echo } from ${echo};`,
      "export const driver = (kit) => {",
      "  const base = echo(kit);",
      "  const capabilities = { ...base.capabilities, models: 'listed' };",
      "  return { ...base, id: 'far-listed', capabilities, models: async () => [{ id: 'far-m1' }] };",
      "};",
    ].join("\n"),
  );
  const ids = (listed: Json): unknown[] =>
    Array.isArray(listed["harnesses"])
      ? listed["harnesses"].map((row: unknown) => (isRecord(row) ? row["id"] : undefined))
      : [];

  const there = await answer(["harnesses", "--device", "far-box"]);
  const here = await answer(["harnesses"]);
  const models = await answer(["models", "--device", "far-box", "far-listed"]);

  expect({ device: there["device"], there: ids(there).includes("far-listed") }).toEqual({
    device: "far-box",
    there: true,
  });
  expect(ids(here)).not.toContain("far-listed");
  expect(models).toMatchObject({ kind: "ok", harness: "far-listed", models: [{ id: "far-m1" }] });
}, 60_000);

test("a device no reach knows answers not_found naming it and exits 1", async () => {
  const env = { ...reach.env, PATH: unknownHost(reach, "nowhere") };

  const { stderr, code } = await cli(["thread", "list", "--device", "nowhere"], "", env);

  expect({
    code,
    said: stderr.startsWith("error: not_found: No machine is named nowhere."),
  }).toEqual({
    code: 1,
    said: true,
  });
});
