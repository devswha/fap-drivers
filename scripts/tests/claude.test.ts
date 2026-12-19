import { afterEach, beforeEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { runConformance } from "../conformance.ts";
import { connect, type Harness, type Preset } from "../sdk.ts";
import { driver } from "../src/drivers/claude.ts";
import { ok, quiet, quietAllWith, testEnv, WAIT_MS } from "./support/client.ts";
import { makeRig, type Rig } from "./support/rig.ts";

const FAKE_CLAUDE = join(import.meta.dir, "support", "fake-claude.ts");
const RECORDED_ID = "00000000-0000-4000-8000-000000000001";

let rig: Rig;
let client: Harness;

const clientWith = (extra: Readonly<Record<string, string>>): Harness =>
  connect({ env: { ...testEnv(rig), ...extra }, home: rig.base, bins: { claude: FAKE_CLAUDE } });

beforeEach(() => {
  rig = makeRig();
  client = clientWith({});
});

afterEach(async () => {
  try {
    rig.release();
    await quietAllWith(client, AbortSignal.timeout(WAIT_MS));
  } finally {
    try {
      rig.dispose();
    } finally {
      rig.restoreEnv();
    }
  }
});

const launches = () => rig.fake().filter((line) => line.kind === "launch");
const flagOf = (argv: readonly string[] | undefined, name: string) => {
  const at = argv?.indexOf(name) ?? -1;
  return at === -1 ? undefined : argv?.[at + 1];
};

const firstTurn = async (params: {
  readonly preset?: Preset;
  readonly reasoning?: "xhigh";
  readonly json_schema?: Readonly<Record<string, unknown>>;
}) => {
  const { thread } = ok(
    await client.thread_create({
      harness: "claude",
      prompt: "go",
      ...(params.preset === undefined ? {} : { permission_preset: params.preset }),
      ...(params.reasoning === undefined ? {} : { reasoning: params.reasoning }),
      ...(params.json_schema === undefined ? {} : { json_schema: params.json_schema }),
    }),
  ).thread;
  await quiet(client, thread);
  return { argv: launches().at(-1)?.argv ?? [], read: ok(await client.thread_read({ thread })) };
};

test("the claude driver fails no conformance clause against the fake", async () => {
  const results = await runConformance(driver, {
    binary: FAKE_CLAUDE,
    state_dir: join(rig.base, "kit"),
  });

  expect(results.filter((result) => result.verdict === "fail")).toEqual([]);
}, 240_000);

test("a print-mode thread forks at launch: the copy continues the source and the source is kept", async () => {
  const results = await runConformance(driver, {
    binary: FAKE_CLAUDE,
    state_dir: join(rig.base, "kit"),
    surface: "print",
  });

  expect(results.filter((result) => result.verdict === "fail")).toEqual([]);
  expect(results.find((result) => result.clause.endsWith("FORK"))).toMatchObject({
    verdict: "pass",
  });
}, 240_000);

test("an assistant record with an authentication error ends the turn as an error", async () => {
  client = clientWith({ FAKE_CLAUDE_WIRE: "claude-auth-failure" });

  const { read } = await firstTurn({});

  expect(read.turn?.status).toBe("error");
  expect(read.turn?.error).toContain("authentication_failed");
});

test("a resumed turn carries --resume and the first turn's --append-system-prompt", async () => {
  const { thread } = ok(await client.thread_create({ harness: "claude", prompt: "a" })).thread;
  await quiet(client, thread);
  ok(await client.thread_send({ thread, message: "b" }));
  await quiet(client, thread);

  const read = ok(await client.thread_read({ thread }));

  const [first, second] = launches();
  const appended = flagOf(first?.argv, "--append-system-prompt");
  expect(first?.argv).not.toContain("--resume");
  expect(flagOf(second?.argv, "--resume")).toBe(RECORDED_ID);
  expect(appended).toBeDefined();
  expect(flagOf(second?.argv, "--append-system-prompt")).toBe(appended);
  expect(read.turn).toMatchObject({ status: "success", response: "BANANA" });
});

test.each([
  ["full-access", ["--dangerously-skip-permissions"]],
  ["auto", ["--permission-mode", "auto"]],
  ["accept-edits", ["--permission-mode", "acceptEdits"]],
  ["read-only", ["--permission-mode", "default"]],
] as const)("preset %s launches claude with its permission flags", async (preset, flags) => {
  const { argv } = await firstTurn({ preset });

  expect(argv.join(" ")).toContain(flags.join(" "));
  expect(argv.includes("--dangerously-skip-permissions")).toBe(preset === "full-access");
});

test("--effort is passed only when the thread has a reasoning level", async () => {
  const plain = await firstTurn({});
  const reasoned = await firstTurn({ reasoning: "xhigh" });

  expect(plain.argv).not.toContain("--effort");
  expect(flagOf(reasoned.argv, "--effort")).toBe("xhigh");
}, 60_000);

test("the result record gives the usage, the cost and the structured output", async () => {
  const schema = { type: "object", properties: { word: { type: "string" } } } as const;

  const plain = await firstTurn({});
  const structured = await firstTurn({ json_schema: schema });

  expect(plain.read.turn).toMatchObject({
    usage: {
      input_tokens: 2,
      output_tokens: 93,
      thinking_tokens: 55,
      cache_read_tokens: 11_109,
      cache_write_tokens: 17_712,
      total_tokens: 11_204,
    },
  });
  // The turn view carries no cost, so it is read from the stored result.
  const turn = plain.read.turn;
  if (turn === undefined || !("result_path" in turn)) {
    throw new Error("the local thread answered with a device turn view");
  }
  const stored: unknown = JSON.parse(readFileSync(turn.result_path, "utf8"));
  expect(stored).toMatchObject({ cost_usd: 0.002_371_79 });
  expect(JSON.parse(flagOf(structured.argv, "--json-schema") ?? "null")).toEqual(schema);
  expect(structured.read.turn?.structured_output).toEqual({ word: "pong" });
}, 60_000);
