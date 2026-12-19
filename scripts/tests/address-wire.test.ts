import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isRecord } from "../src/core/files.ts";
import { Refusal } from "../src/core/result.ts";

import { ok, quietAll, WAIT_MS } from "./support/client.ts";
import { makeReach, type Reach } from "./support/reach.ts";
import { makeRig, type Rig } from "./support/rig.ts";

// Gate review 19: what an older caller forwards (`call --device local`, `poll`, `events --cursor`)
// names a thread by its whole id here, never by a name or the start of an id; a bare start of an
// id on a client bound to a device is still read there; a device stream refused for its protocol
// says so.

let rig: Rig;
let reach: Reach;

beforeEach(() => {
  rig = makeRig({ detect: true });
  reach = makeReach(rig, "hc");
});

afterEach(async () => {
  rig.release();
  await quietAll(reach.there);
  await quietAll(reach.client());
  rig.dispose();
});

const CLI = join(import.meta.dir, "..", "cli.ts");

/** Runs this skill's cli.ts with `env` and JSON on stdin, and parses the JSON it prints. */
const runCli = async (
  env: Readonly<Record<string, string>>,
  argv: readonly string[],
  input: object,
): Promise<unknown> => {
  const child = Bun.spawn([Bun.which("bun") ?? "bun", CLI, ...argv], {
    env,
    stdin: new Blob([JSON.stringify(input)]),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  const answer: unknown = JSON.parse(stdout);
  return answer;
};

const spawned = async (argv: readonly string[], extra: Record<string, string> = {}) => {
  const child = Bun.spawn([Bun.which("bun") ?? "bun", CLI, ...argv], {
    env: { ...reach.env, ...extra },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { code, stdout, refusal: stderr.split(":")[0] };
};

test("an older caller's call --device local names its thread by the whole id only", async () => {
  const made = ok(
    await reach.client().thread_create({ harness: "echo", name: "planner", prompt: "a" }),
  );
  const id = made.thread.thread;

  const answers = [];
  for (const thread of ["planner", id.slice(0, 13), id]) {
    answers.push(await runCli(reach.env, ["call", "thread_read", "--device", "local"], { thread }));
  }

  expect(answers.map((answer) => (isRecord(answer) ? answer["kind"] : undefined))).toEqual([
    "error",
    "error",
    "ok",
  ]);
  expect(answers[0]).toMatchObject({ error: { code: "not_found" } });
  expect(answers[1]).toMatchObject({ error: { code: "not_found" } });
});

test("an older caller's poll and events stream name their thread by the whole id only", async () => {
  const made = ok(
    await reach.client().thread_create({ harness: "echo", name: "planner", prompt: "a" }),
  );
  const id = made.thread.thread;
  ok(await reach.client().thread_read({ thread: id, wait_ms: WAIT_MS }));

  const byName = await spawned(["poll", "planner", "--wait-ms", "0"]);
  const byStart = await spawned(["poll", id.slice(0, 13), "--wait-ms", "0"]);
  const events = await spawned(["events", "planner", "--cursor", "--until-idle"]);
  const whole = await spawned(["poll", id, "--wait-ms", "0"]);

  for (const refused of [byName, byStart, events]) {
    expect([refused.code, refused.stdout, refused.refusal]).toEqual([1, "", "not_found"]);
  }
  expect(whole.code).toBe(0);
});

test("a poll of <this machine's name>/<id> reads the thread here", async () => {
  const env = { OMO_HARNESS_MACHINE: "station" };
  const made = ok(await reach.client(env).thread_create({ harness: "echo", prompt: "a" }));
  ok(await reach.client(env).thread_read({ thread: made.thread.thread, wait_ms: WAIT_MS }));

  const polled = await spawned(["poll", `station/${made.thread.thread}`, "--wait-ms", "0"], env);

  expect(polled.code).toBe(0);
  expect(polled.stdout).toContain('"kind":"cursor"');
});

test("a device that streams in another protocol is refused as an outdated skill", async () => {
  const dir = join(rig.base, "newer-skill");
  mkdirSync(join(dir, "scripts"), { recursive: true });
  writeFileSync(
    join(dir, "scripts", "cli.ts"),
    [
      'console.error("unsupported: This machine\'s skill streams in protocol 99, the call 5; it streamed nothing.");',
      "process.exitCode = 1;",
    ].join("\n"),
  );
  const link = join(reach.far, ".agents", "skills", "omo-harness");
  rmSync(link);
  symlinkSync(dir, link);

  let refused: unknown;
  try {
    for await (const _ of reach.client().events({
      thread: "far-box/01a21304-68a0-7118-9d5c-271623044437",
      replay: true,
      until_idle: true,
    })) {
      break;
    }
  } catch (error) {
    refused = error;
  }

  expect(refused).toBeInstanceOf(Refusal);
  expect(refused instanceof Refusal ? refused.body : undefined).toMatchObject({
    code: "unsupported",
    details: { reason: "device_skill_outdated" },
  });
});

test("legacy poll and cursor streams require an explicit workspace grant", async () => {
  const { thread } = ok(await reach.client().thread_create({ harness: "echo" })).thread;
  const other = { OMO_HARNESS_WORKSPACE: reach.far };
  for (const flags of [
    ["poll", thread, "--wait-ms", "0"],
    ["events", thread, "--cursor", "--until-idle"],
  ]) {
    const refused = await spawned(flags, other);
    expect([refused.code, refused.refusal]).toEqual([1, "scope_denied"]);
    expect((await spawned([...flags, "--all-scope"], other)).code).toBe(0);
  }
});
