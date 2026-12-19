import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runConformance } from "../conformance.ts";
import { connect, type Harness, type Preset } from "../sdk.ts";
import { isRecord } from "../src/core/disk/files.ts";
import { driver, models as listAgyModels } from "../src/drivers/agy.ts";
import { ok, quiet, quietAll, testEnv } from "./support/client.ts";
import { makeRig, type Rig } from "./support/rig.ts";

const FAKE_AGY = join(import.meta.dir, "support", "fake-agy.ts");
const WIRE = join(import.meta.dir, "fixtures", "wire");
const RECORDED_ID = "00000000-0000-4000-8000-000000000001";

let rig: Rig;
let client: Harness;

beforeEach(() => {
  rig = makeRig();
  client = connect({ env: testEnv(rig), home: rig.base, bins: { agy: FAKE_AGY } });
});

afterEach(async () => {
  rig.release();
  await quietAll(client);
  rig.dispose();
});

const launches = () => rig.fake().filter((line) => line.kind === "launch");
const flagOf = (argv: readonly string[] | undefined, name: string) => {
  const at = argv?.indexOf(name) ?? -1;
  return at === -1 ? undefined : argv?.[at + 1];
};
const sentFrame = (fixture: string): unknown => {
  const line: unknown = JSON.parse(
    readFileSync(join(WIRE, `${fixture}.ndjson`), "utf8").split("\n")[0] ?? "",
  );
  return isRecord(line) ? line["__sent"] : undefined;
};

const turn = async (params: { readonly preset?: Preset; readonly reasoning?: "xhigh" }) => {
  const { thread } = ok(
    await client.thread_create({
      harness: "agy",
      prompt: "go",
      ...(params.preset === undefined ? {} : { permission_preset: params.preset }),
      ...(params.reasoning === undefined ? {} : { reasoning: params.reasoning }),
    }),
  ).thread;
  await quiet(client, thread);
  return launches().at(-1)?.argv ?? [];
};

test("the agy driver fails no conformance clause against the fake", async () => {
  const results = await runConformance(driver, {
    binary: FAKE_AGY,
    state_dir: join(rig.base, "kit"),
  });

  expect(results.filter((result) => result.verdict === "fail")).toEqual([]);
}, 240_000);

test("the prompt is the content of the one stdin frame and never on the argv", async () => {
  const prompt = "Remember the word BANANA. Reply with exactly: pong";
  const { thread } = ok(await client.thread_create({ harness: "agy", prompt })).thread;
  await quiet(client, thread);

  const stdin = rig.fake().filter((line) => line.kind === "stdin");
  const argv = launches()[0]?.argv ?? [];
  expect(stdin.map((line): unknown => JSON.parse(line.text))).toEqual([sentFrame("agy-first")]);
  expect(argv.some((arg) => arg.includes("BANANA"))).toBe(false);
  expect(argv).not.toContain("--print");
  expect(argv.slice(0, 4)).toEqual([
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
  ]);
});

test("a second turn resumes the conversation agy reported", async () => {
  const { thread } = ok(await client.thread_create({ harness: "agy", prompt: "a" })).thread;
  await quiet(client, thread);
  ok(await client.thread_send({ thread, message: "b" }));
  await quiet(client, thread);

  const read = ok(await client.thread_read({ thread }));

  const [first, second] = launches();
  expect(first?.argv).not.toContain("--conversation");
  expect(flagOf(second?.argv, "--conversation")).toBe(RECORDED_ID);
  expect(read.turn).toMatchObject({ status: "success", response: "BANANA\n" });
}, 60_000);

test.each([
  ["full-access", ["--dangerously-skip-permissions"]],
  ["auto", ["--mode", "auto"]],
  ["accept-edits", ["--mode", "accept-edits"]],
  ["read-only", ["--mode", "plan"]],
] as const)(
  "preset %s launches agy with its permission flags",
  async (preset, flags) => {
    const argv = await turn({ preset });

    expect(argv.join(" ")).toContain(flags.join(" "));
    expect(argv.includes("--dangerously-skip-permissions")).toBe(preset === "full-access");
  },
  60_000,
);

test("a reasoning level is passed as --effort", async () => {
  const argv = await turn({ reasoning: "xhigh" });

  expect(flagOf(argv, "--effort")).toBe("xhigh");
});

test("a model fragment resolves to the one listed model it names and refuses an ambiguous one", async () => {
  const resolved = ok(await client.thread_create({ harness: "agy", model: "hydrogen" }));

  const ambiguous = await client.thread_create({ harness: "agy", model: "neon" });

  expect(resolved.thread.model).toBe("gemini-4-hydrogen-high");
  expect(ambiguous).toMatchObject({ kind: "error", error: { code: "model_ambiguous" } });
});

test("agy models refuses a region-blocked host with region_blocked detail and actionable next_action", async () => {
  const blocked = join(rig.base, "agy-region-blocked");
  writeFileSync(
    blocked,
    "#!/bin/sh\necho 'FAILED_PRECONDITION (code 400): User location is not supported for the API use.' >&2\nexit 1\n",
  );
  chmodSync(blocked, 0o755);

  const failed = await listAgyModels(
    { env: testEnv(rig), home: rig.base, which: () => blocked },
    blocked,
  ).catch((error: unknown) => error);

  expect(failed).toMatchObject({
    body: {
      code: "harness_unavailable",
      next_action: expect.stringContaining("location"),
      details: { region_blocked: true },
    },
  });
});

test("an agy print turn ending with a location restriction carries error_kind region_blocked and next_action", async () => {
  const regionTurn = join(rig.base, "agy-region-turn");
  writeFileSync(
    regionTurn,
    [
      "#!/bin/sh",
      'if [ "$1" = models ]; then printf "gemini-4-neon-high\\tGemini 4 Neon (High)\\n"; exit 0; fi',
      "cat >/dev/null",
      `printf '%s\\n' '{"event":"result","result":{"status":"ERROR","response":"","error":"FAILED_PRECONDITION (code 400): User location is not supported for the API use."}}'`,
      "exit 1",
      "",
    ].join("\n"),
  );
  chmodSync(regionTurn, 0o755);

  const regional = connect({ env: testEnv(rig), home: rig.base, bins: { agy: regionTurn } });
  try {
    const { thread } = ok(await regional.thread_create({ harness: "agy", prompt: "go" })).thread;
    await quiet(regional, thread);
    const read = ok(await regional.thread_read({ thread }));
    expect(read.turn).toMatchObject({
      status: "error",
      error: "FAILED_PRECONDITION (code 400): User location is not supported for the API use.",
      error_kind: "region_blocked",
      next_action: expect.stringContaining("location"),
    });
  } finally {
    await quietAll(regional);
  }
});
