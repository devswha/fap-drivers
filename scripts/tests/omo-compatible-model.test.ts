import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { connect, type Harness } from "../sdk.ts";
import { parseFacts } from "../src/conformance/protocol.ts";
import { ok, quiet, quietAll, testEnv } from "./support/client.ts";
import { makeRig, type Rig } from "./support/rig.ts";

// The model an omo-compatible thread runs when the create names none: the machine's own omo
// default, read from the settings in omo's agent dir, and the list omo prints.

const FAKE_OMO = join(import.meta.dir, "support", "fake-omo-compatible.ts");

let rig: Rig;
let clients: Harness[];

beforeEach(() => {
  rig = makeRig();
  clients = [];
});

afterEach(async () => {
  rig.release();
  await Promise.all(clients.map(quietAll));
  rig.dispose();
});

const clientWith = (extra: Readonly<Record<string, string>> = {}) => {
  for (const [name, value] of Object.entries(extra)) rig.set(name, value);
  const env = { ...testEnv(rig), ...extra };
  const client = connect({ env, home: rig.base, bins: { "omo-compatible": FAKE_OMO } });
  clients.push(client);
  return client;
};

// An agent dir of the fake's whose settings.json holds `settings`.
const agentDir = (settings: Readonly<Record<string, string>>): string => {
  const dir = join(rig.base, "omo-agent");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "settings.json"), JSON.stringify(settings));
  return dir;
};

// The fake writes its record on its first launch, so no file means nothing started.
const launches = () => {
  const record = join(rig.base, "fake.ndjson");
  if (!existsSync(record)) return [];
  return parseFacts(readFileSync(record, "utf8")).flatMap((fact) =>
    fact.kind === "launch" ? [fact] : [],
  );
};

const modelFlag = (argv: readonly string[] | undefined): string | undefined => {
  const at = argv?.indexOf("--model") ?? -1;
  return at === -1 ? undefined : argv?.[at + 1];
};

test("with no model the child runs the machine's omo default, provider included", async () => {
  const dir = agentDir({
    defaultProvider: "anthropic-subscription",
    defaultModel: "claude-opus-5-5",
  });
  const client = clientWith({ HARNESS_FAKE_AGENT_DIR: dir });
  const created = ok(await client.thread_create({ harness: "omo-compatible", prompt: "go" }));
  await quiet(client, created.thread.thread);

  expect(created.thread.model).toBe("anthropic-subscription/claude-opus-5-5");
  expect(modelFlag(launches()[0]?.argv)).toBe("anthropic-subscription/claude-opus-5-5");
});

test("a model the create names is passed as given", async () => {
  const client = clientWith({ HARNESS_FAKE_AGENT_DIR: agentDir({}) });
  const created = ok(
    await client.thread_create({
      harness: "omo-compatible",
      prompt: "go",
      model: "openai/gpt-6.2-sol",
    }),
  );
  await quiet(client, created.thread.thread);

  expect(modelFlag(launches()[0]?.argv)).toBe("openai/gpt-6.2-sol");
});

test("with no model and no omo default, create refuses and starts nothing", async () => {
  const client = clientWith({
    HARNESS_FAKE_AGENT_DIR: agentDir({ defaultModel: "claude-opus-5-5" }),
  });
  const created = await client.thread_create({ harness: "omo-compatible", prompt: "go" });

  expect(created).toMatchObject({ kind: "error", error: { code: "invalid_arguments" } });
  expect(launches()).toEqual([]);
});

test("models lists what omo --list-models prints, provider-qualified", async () => {
  const listed = ok(await clientWith().models({ harness: "omo-compatible" }));

  expect(listed.models.map((model) => model.id)).toEqual([
    "anthropic/claude-opus-4-5-20251101",
    "anthropic/claude-opus-5-5",
    "anthropic-subscription/claude-opus-4-5-20251101",
    "anthropic-subscription/claude-opus-5-5",
    "openai/gpt-6.2-sol",
  ]);
});
