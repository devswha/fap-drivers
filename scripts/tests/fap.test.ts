import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { runConformance, specFactory } from "../conformance.ts";
import { openBench } from "../src/conformance/bench.ts";
import { seq } from "../src/conformance/recovery.ts";
import { connect, type Harness } from "../sdk.ts";
import { isRecord } from "../src/core/disk/files.ts";
import { bunBinary } from "../src/core/env-secrets/env.ts";
import type { ThreadContext, TurnIo } from "../src/driver-kit/contract.ts";
import { parseSpec, specProblem, type FapSpec } from "../src/driver-kit/fap-spec.ts";
import { fapDriver, TERMINAL_BRIDGE } from "../src/driver-kit/fap.ts";
import { kit } from "../src/driver-kit/kit.ts";
import { ok, quiet, quietAll, testEnv } from "./support/client.ts";
import { makeRig, type Rig } from "./support/rig.ts";

const FAKE_FAP = join(import.meta.dir, "support", "fake-fap.ts");
const CONFORMANCE = join(import.meta.dir, "..", "conformance.ts");

const SPEC: FapSpec = {
  fap: 1,
  id: "fap-echo",
  label: "An agent that only speaks FAP",
  wire: "fap",
  command: [FAKE_FAP],
  steer: true,
  resume: true,
};

let rig: Rig;
const clients: Harness[] = [];

beforeEach(() => {
  rig = makeRig();
});

afterEach(async () => {
  rig.release();
  await Promise.all(clients.splice(0).map(quietAll));
  rig.dispose();
});

const withSpecs = (files: Readonly<Record<string, unknown>>, bin?: string): Harness => {
  const dir = join(rig.base, "specs");
  mkdirSync(dir, { recursive: true });
  for (const [name, body] of Object.entries(files)) {
    writeFileSync(join(dir, name), typeof body === "string" ? body : JSON.stringify(body));
  }
  const env = testEnv(rig);
  const PATH = bin === undefined ? env["PATH"] : `${bin}:${env["PATH"] ?? ""}`;
  const client = connect({
    env: { ...env, ...(PATH === undefined ? {} : { PATH }), FAP_DRIVERS_PATH: dir },
    home: rig.base,
  });
  clients.push(client);
  return client;
};

test("an agent that only speaks FAP fails no conformance clause", async () => {
  const specs = join(rig.base, "kit-specs");
  mkdirSync(specs, { recursive: true });
  writeFileSync(join(specs, "fap-echo.json"), JSON.stringify(SPEC));

  const results = await runConformance(specFactory(SPEC), {
    binary: FAKE_FAP,
    state_dir: join(rig.base, "kit"),
    env: { FAP_DRIVERS_PATH: specs },
  });

  expect(results.filter((result) => result.verdict === "fail")).toEqual([]);
}, 240_000);

// The documented command, run on a copy of fake-fap kept outside the repo whose one change is the
// import fap.md gives, and on a spec whose command names no real program.
test("a stand-in outside the repo that imports the protocol from the kit fails no clause", async () => {
  const dir = join(rig.base, "elsewhere");
  mkdirSync(dir, { recursive: true });
  const source = await Bun.file(FAKE_FAP).text();
  const copied = source.replace(
    /import (\{[^}]*\}) from "\.\.\/\.\.\/src\/conformance\/protocol\.ts";/,
    "const $1 = await import(process.env.HARNESS_KIT_PROTOCOL);",
  );
  expect(copied).not.toBe(source);
  writeFileSync(join(dir, "my-stand-in.ts"), copied);
  chmodSync(join(dir, "my-stand-in.ts"), 0o755);
  writeFileSync(
    join(dir, "my-agent.json"),
    JSON.stringify({ ...SPEC, id: "my-agent", command: ["my-agent-not-on-path"] }),
  );

  const child = Bun.spawn(
    [process.execPath, CONFORMANCE, "--driver", "my-agent.json", "--binary", "my-stand-in.ts"],
    { cwd: dir, env: testEnv(rig), stdout: "pipe", stderr: "pipe" },
  );
  const [out, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);

  expect(out.split("\n").filter((line) => line.includes(" fail "))).toEqual([]);
  expect(code).toBe(0);
}, 240_000);

// A stand-in copied out of the repo keeps fake-fap's relative import of the protocol module,
// so every launch dies before it records anything.
test("C14-SEQ fails against a stand-in that crashes on launch", async () => {
  const crashing = join(rig.base, "elsewhere", "my-stand-in.ts");
  mkdirSync(join(rig.base, "elsewhere"), { recursive: true });
  writeFileSync(crashing, '#!/usr/bin/env bun\nimport "../../src/conformance/protocol.ts";\n');
  chmodSync(crashing, 0o755);
  const specs = join(rig.base, "kit-specs");
  mkdirSync(specs, { recursive: true });
  writeFileSync(join(specs, "fap-echo.json"), JSON.stringify(SPEC));
  const bench = openBench(join(rig.base, "kit"), SPEC.id, {
    binary: crashing,
    state_dir: join(rig.base, "kit"),
    env: { FAP_DRIVERS_PATH: specs },
  });

  try {
    const judged = await seq({ driver: fapDriver(SPEC, kit), bench: () => bench });

    expect(judged).toEqual({ verdict: "fail", detail: "the first turn ended error" });
  } finally {
    await bench.close();
  }
}, 60_000);

test("a spec file alone makes a harness that answers, takes a second message and closes", async () => {
  const client = withSpecs({ "fap-echo.json": SPEC });

  const listed = ok(await client.harnesses()).harnesses.find((row) => row.id === "fap-echo");
  const { thread } = ok(await client.thread_create({ harness: "fap-echo", prompt: "one" })).thread;
  await quiet(client, thread);
  ok(await client.thread_send({ thread, message: "two" }));
  await quiet(client, thread);
  const read = ok(await client.thread_read({ thread }));
  const closed = ok(await client.thread_close({ thread }));

  expect(listed).toMatchObject({ origin: "external", available: true });
  expect(read.turn).toMatchObject({
    turn_id: "t0002",
    status: "success",
    response: "fap: two",
    failures: { count: 0, since_last_edit: 0 },
  });
  expect(closed.closed).toBe(true);
}, 60_000);

test("a prompt frame carries the caller's blocks only when one of them is more than text", async () => {
  const client = withSpecs({ "fap-echo.json": SPEC });
  const file = join(rig.base, "notes.md");
  writeFileSync(file, "x");

  const { thread } = ok(
    await client.thread_create({ harness: "fap-echo", prompt: "look", attachments: [file] }),
  ).thread;
  await quiet(client, thread);
  ok(await client.thread_send({ thread, message: "plain" }));
  await quiet(client, thread);

  const prompts = rig.fake().flatMap((fact): Record<string, unknown>[] => {
    if (fact.kind !== "stdin") return [];
    const frame: unknown = JSON.parse(fact.text);
    return isRecord(frame) && frame["type"] === "prompt" ? [frame] : [];
  });
  const uri = pathToFileURL(file).href;
  expect(prompts).toHaveLength(2);
  expect(prompts[0]?.["message"]).toEndWith(`look\n\n${uri}`);
  expect(prompts[0]?.["content"]).toEqual([
    { type: "text", text: "look" },
    { type: "resource_link", uri, name: "notes.md", mime_type: "application/octet-stream" },
  ]);
  expect(prompts[1]).toMatchObject({ message: "plain" });
  expect(prompts[1]).not.toHaveProperty("content");
}, 60_000);

// Stand-ins on a PATH of their own: an agent that names its version, and herdr-core.
const standIns = (): { readonly bin: string; readonly agent: string } => {
  const bin = join(rig.base, "agent-bin");
  mkdirSync(bin, { recursive: true });
  const agent = join(bin, "my-agent");
  writeFileSync(agent, "#!/bin/sh\necho 'my-agent 2.0'\n");
  writeFileSync(join(bin, "hc"), "#!/bin/sh\nexit 0\n");
  chmodSync(agent, 0o755);
  chmodSync(join(bin, "hc"), 0o755);
  return { bin, agent };
};

test.each([
  ["an interpreter's script over fap", "fap", (agent: string) => ["sh", agent, "--fap"]],
  ["a terminal agent", "terminal", () => ["my-agent"]],
] as const)(
  "a spec row for %s reports the agent's binary and version",
  async (_, wire, command) => {
    const { bin, agent } = standIns();
    const spec = { ...SPEC, id: "my-agent", wire, command: command(agent) };

    const listed = ok(await withSpecs({ "my-agent.json": spec }, bin).harnesses());

    expect(listed.harnesses.find((row) => row.id === "my-agent")).toMatchObject({
      binary: agent,
      version: "my-agent 2.0",
      available: true,
    });
  },
);

test("an interpreter's script that cannot start by itself is listed with no version", async () => {
  const { bin, agent } = standIns();
  writeFileSync(agent, "echo 'my-agent 2.0'\n");
  const spec = { ...SPEC, id: "my-agent", command: ["sh", agent] };

  const listed = ok(await withSpecs({ "my-agent.json": spec }, bin).harnesses());

  expect(listed.harnesses.find((row) => row.id === "my-agent")).toMatchObject({
    binary: agent,
    version: null,
    available: true,
  });
});

test("an agent script run by an interpreter is listed as the script and still answers", async () => {
  const client = withSpecs({ "fap-echo.json": { ...SPEC, command: ["bun", FAKE_FAP] } });

  const listed = ok(await client.harnesses()).harnesses.find((row) => row.id === "fap-echo");
  const { thread } = ok(await client.thread_create({ harness: "fap-echo", prompt: "one" })).thread;
  await quiet(client, thread);
  const read = ok(await client.thread_read({ thread }));

  expect(listed).toMatchObject({ binary: FAKE_FAP, available: true });
  expect(read.turn).toMatchObject({ status: "success", response: "fap: one" });
}, 60_000);

// What a spec's driver starts for a thread, read from the spawn it asks for and answered by an
// exit, so nothing runs.
const spawned = async (spec: FapSpec, binary: string): Promise<readonly string[]> => {
  let argv: readonly string[] = [];
  const io: TurnIo = {
    emit: () => undefined,
    recorded: () => Promise.resolve({ lines: [], stderr: "", steps: [] }),
    record: () => Promise.resolve(),
    session: () => undefined,
    spawn: (command) => {
      argv = command.argv;
      return {
        pid: 0,
        exited: Promise.resolve({ code: 1, signal: null }),
        stdin: { write: () => undefined, end: () => undefined },
        lines: (async function* () {})(),
        stderr: () => Promise.resolve(""),
      };
    },
    interrupted: new AbortController().signal,
    interruptAnswered: () => Promise.resolve(),
    interruptTaken: () => undefined,
    steers: (async function* () {})(),
    controls: (async function* () {})(),
  };
  const thread: ThreadContext = {
    thread: "t",
    binary,
    cwd: "/",
    model: "m",
    preset: "full-access",
    add_dirs: [],
    extra_args: [],
    env: { PATH: process.env["PATH"] ?? "" },
    hide: [],
  };
  await fapDriver(spec, kit).open(thread).run({ turn_id: "t0001", message: "hi", model: "m" }, io);
  return argv;
};

test("a terminal spec's thread runs its own binary through the bridge, which bun runs", async () => {
  const spec: FapSpec = { ...SPEC, wire: "terminal", command: ["my-agent", "--yolo"] };

  const argv = await spawned(spec, "/opt/bin/agent");

  expect(argv).toEqual([bunBinary(), TERMINAL_BRIDGE, "--", "/opt/bin/agent", "--yolo"]);
});

test("an interpreter's spec runs the thread's script with the interpreter on PATH", async () => {
  const spec: FapSpec = { ...SPEC, command: ["bun", "./agent.ts", "--fap"] };

  const argv = await spawned(spec, "/opt/agent/agent.ts");

  expect(argv).toEqual([bunBinary(), "/opt/agent/agent.ts", "--fap"]);
});

test("a terminal-wire spec offers only full-access and no reasoning level and reports no tool calls", async () => {
  const client = withSpecs({
    "term-cat.json": { fap: 1, id: "term-cat", label: "cat", wire: "terminal", command: ["cat"] },
  });

  const row = ok(await client.harnesses()).harnesses.find((listed) => listed.id === "term-cat");

  expect(row?.capabilities).toMatchObject({
    presets: ["full-access"],
    reasoning: [],
    tool_calls_unreported: true,
  });
});

test.each([
  [{ ...SPEC, command: [] }, "command:"],
  [{ ...SPEC, wire: "smoke-signals" }, "wire:"],
  [{ ...SPEC, fap: 2 }, "fap:"],
  [{ ...SPEC, id: "Bad Id" }, "id:"],
])("a spec missing a sound %# field is refused naming that field", async (spec, field) => {
  const client = withSpecs({ "broken.json": spec });

  const rejected = ok(await client.harnesses()).rejected;

  expect(specProblem(spec)?.startsWith(field)).toBe(true);
  expect(rejected).toEqual([
    expect.objectContaining({ reason: expect.stringContaining(`FAP spec: ${field}`) }),
  ]);
});

test("a spec file that is not JSON is refused as such", () => {
  expect(parseSpec("{ wire: fap")).toMatchObject({ reason: expect.stringContaining("not JSON") });
});
