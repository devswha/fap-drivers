import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runConformance } from "../conformance.ts";
import { connect, type Harness, type Preset } from "../sdk.ts";
import { contextFile } from "../src/core/drivers/context.ts";
import { eventsFile } from "../src/core/events/events.ts";
import { ThreadId } from "../src/core/primitives/ids.ts";
import { threadPath } from "../src/core/thread-store/store.ts";
import { codexDefaults } from "../src/drivers/codex-app/local.ts";
import { driver } from "../src/drivers/codex.ts";
import { ok, quiet, quietAll, testEnv } from "./support/client.ts";
import { makeRig, type Rig } from "./support/rig.ts";

const FAKE_CODEX = join(import.meta.dir, "support", "fake-codex.ts");
const RECORDED_ID = "00000000-0000-4000-8000-000000000001";
const REFRESH = "Your access token could not be refreshed. Please log out and sign in again.";

let rig: Rig;
let client: Harness;

const clientWith = (extra: Readonly<Record<string, string>> = {}): Harness =>
  connect({ env: { ...testEnv(rig), ...extra }, home: rig.base, bins: { codex: FAKE_CODEX } });

beforeEach(() => {
  rig = makeRig();
  client = clientWith();
});

afterEach(async () => {
  rig.release();
  await quietAll(client);
  rig.dispose();
});

const launches = () => rig.fake().filter((line) => line.kind === "launch");
const threadDir = (thread: string) => threadPath(join(rig.base, "state"), ThreadId(thread));

const twoTurns = async (preset: Preset) => {
  const { thread } = ok(
    await client.thread_create({ harness: "codex", prompt: "a", permission_preset: preset }),
  ).thread;
  await quiet(client, thread);
  ok(await client.thread_send({ thread, message: "b" }));
  await quiet(client, thread);
  return { thread, argv: launches().at(-1)?.argv ?? [] };
};

test("the codex driver fails no conformance clause against the fake", async () => {
  const results = await runConformance(driver, {
    binary: FAKE_CODEX,
    state_dir: join(rig.base, "kit"),
  });

  expect(results.filter((result) => result.verdict === "fail")).toEqual([]);
}, 240_000);

test("an exec-mode thread forks at launch with codex exec fork, and the source is kept", async () => {
  const results = await runConformance(driver, {
    binary: FAKE_CODEX,
    state_dir: join(rig.base, "kit"),
    surface: "exec",
  });

  expect(results.filter((result) => result.verdict === "fail")).toEqual([]);
  expect(results.find((result) => result.clause.endsWith("FORK"))).toMatchObject({
    verdict: "pass",
  });
}, 240_000);

test("a failed token refresh ends the turn as an error carrying codex's message", async () => {
  const failing = clientWith({ FAKE_CODEX_WIRE: "codex-token-failure" });
  const { thread } = ok(await failing.thread_create({ harness: "codex", prompt: "go" })).thread;
  await quiet(failing, thread);

  const read = ok(await failing.thread_read({ thread }));

  expect(read.turn).toMatchObject({ status: "error", error: REFRESH });
});

test.each([
  ["read-only", "read-only"],
  ["auto", "workspace-write"],
] as const)(
  "a resumed %s turn puts --sandbox before resume and the session after it",
  async (preset, mode) => {
    const { argv } = await twoTurns(preset);

    const at = argv.indexOf("resume");
    expect(at).toBeGreaterThan(0);
    expect(argv.slice(at - 2, at + 2)).toEqual(["--sandbox", mode, "resume", RECORDED_ID]);
    expect(argv).not.toContain("--dangerously-bypass-approvals-and-sandbox");
  },
);

test("a resumed full-access turn carries the bypass flag after resume and no sandbox", async () => {
  const { argv } = await twoTurns("full-access");

  const at = argv.indexOf("resume");
  expect(argv[at + 1]).toBe(RECORDED_ID);
  expect(argv.indexOf("--dangerously-bypass-approvals-and-sandbox")).toBeGreaterThan(at);
  expect(argv).not.toContain("--sandbox");
});

test("the context text leads the first message only", async () => {
  const { thread } = await twoTurns("full-access");

  const context = readFileSync(contextFile(threadDir(thread)), "utf8");
  const stdin = rig.fake().filter((line) => line.kind === "stdin");
  expect(stdin.map((line) => line.text)).toEqual([`${context}\n\na`, "b"]);
});

test("a reasoning level is passed as a model_reasoning_effort override", async () => {
  const { thread } = ok(
    await client.thread_create({ harness: "codex", prompt: "go", reasoning: "off" }),
  ).thread;
  await quiet(client, thread);

  const argv = launches().at(-1)?.argv ?? [];
  expect(argv[argv.indexOf("-c") + 1]).toBe('model_reasoning_effort="none"');
});

test("a schema thread passes --output-schema with its file on first and resumed turns", async () => {
  const { thread } = ok(
    await client.thread_create({
      harness: "codex",
      prompt: "a",
      json_schema: {
        type: "object",
        properties: { block: { type: "number" } },
        required: ["block"],
        additionalProperties: false,
      },
    }),
  ).thread;
  await quiet(client, thread);
  ok(await client.thread_send({ thread, message: "b" }));
  await quiet(client, thread);

  const [first, second] = launches();
  const schema = join(threadDir(thread), "schema.json");
  for (const argv of [first?.argv ?? [], second?.argv ?? []]) {
    const at = argv.indexOf("--output-schema");
    expect(at).toBeGreaterThan(argv.indexOf("exec"));
    expect(argv[at + 1]).toBe(schema);
  }
  // The resume help lists the flag beside --json, so a resumed turn carries it after resume.
  expect(second?.argv).toContain("resume");
  expect(second?.argv.indexOf("--output-schema") ?? -1).toBeGreaterThan(
    second?.argv.indexOf("resume") ?? -1,
  );
});

test("a command execution is logged as a tool call with its output", async () => {
  const tooling = clientWith({ FAKE_CODEX_WIRE: "codex-tool" });
  const { thread } = ok(await tooling.thread_create({ harness: "codex", prompt: "go" })).thread;
  await quiet(tooling, thread);

  const tools = readFileSync(eventsFile(threadDir(thread)), "utf8")
    .split("\n")
    .filter((line) => line.includes('"kind":"tool"'))
    .map((line): unknown => JSON.parse(line));
  expect(tools).toMatchObject([
    {
      name: "shell",
      content: JSON.stringify({ command: "/bin/zsh -lc 'echo harness-tool-ok .'" }),
    },
    { name: "shell", content: "harness-tool-ok .\n", failed: false },
  ]);
});

const localFile = () => {
  const dir = join(rig.base, ".config", "fap-drivers");
  mkdirSync(dir, { recursive: true });
  return join(dir, "codex.json");
};

test("Codex reads defaults only from the selected home and rejects malformed overrides", () => {
  const path = localFile();
  writeFileSync(path, JSON.stringify({ model_provider: "my_provider" }));
  expect(codexDefaults(rig.base)).toEqual({ model: "gpt-6-astra", provider: "my_provider" });
  expect(codexDefaults(join(rig.base, "other"))).toEqual({ model: "gpt-6-astra" });
  for (const invalid of [
    "{",
    "null",
    '{"api_key":"secret"}',
    '{"model_provider":"--bad"}',
    '{"default_model":""}',
  ]) {
    writeFileSync(path, invalid);
    expect(() => codexDefaults(rig.base)).toThrow(path);
  }
});

test("exec uses local provider and allows explicit model selection", async () => {
  writeFileSync(
    localFile(),
    JSON.stringify({ default_model: "custom-model", model_provider: "my_provider" }),
  );
  client = clientWith();
  for (const model of [undefined, "explicit-model"]) {
    const created = ok(
      await client.thread_create({
        harness: "codex",
        surface: "exec",
        prompt: "go",
        ...(model === undefined ? {} : { model }),
      }),
    ).thread;
    await quiet(client, created.thread);
    expect(created.model).toBe(model ?? "custom-model");
    expect(launches().at(-1)?.argv).toContain('model_provider="my_provider"');
  }
});

test("a runner keeps the SDK config home even with a different process HOME", async () => {
  writeFileSync(localFile(), JSON.stringify({ model_provider: "selected" }));
  client = clientWith({ HOME: join(rig.base, "process-home") });
  const { thread } = ok(
    await client.thread_create({ harness: "codex", surface: "exec", prompt: "go" }),
  ).thread;
  await quiet(client, thread);
  expect(launches().at(-1)?.argv).toContain('model_provider="selected"');
});
