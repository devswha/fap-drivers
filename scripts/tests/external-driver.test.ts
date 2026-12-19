import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { driver } from "../examples/driver-example.ts";
import { connect, type Harness } from "../sdk.ts";
import { kit } from "../src/driver/kit.ts";
import { ok, quietAll, testEnv, WAIT_MS } from "./support/client.ts";
import { makeRig, type Rig } from "./support/rig.ts";

// The example driver of references/attach-a-harness.md, run the way the recipe says to run it.
const SCRIPTS = join(import.meta.dir, "..");
const EXAMPLES = join(SCRIPTS, "examples");
const EXAMPLE = join(EXAMPLES, "driver-example.ts");
const FAKE = join(import.meta.dir, "support", "fake-echo.ts");
const RECIPE = join(SCRIPTS, "..", "references", "attach-a-harness.md");
// Fifteen clauses, each starting several runners and harness processes.
const KIT_MS = 240_000;

let rig: Rig;
let client: Harness;

const clientOver = (drivers: string): Harness =>
  connect({
    env: { ...testEnv(rig), OMO_HARNESS_DRIVERS: drivers },
    home: rig.base,
    bins: { example: FAKE },
  });

beforeEach(() => {
  rig = makeRig();
  client = clientOver(EXAMPLES);
});

afterEach(async () => {
  rig.release();
  await quietAll(client);
  rig.dispose();
});

test("the example in OMO_HARNESS_DRIVERS is listed as an external harness", async () => {
  const listed = ok(await client.harnesses());

  const row = listed.harnesses.find((each) => each.id === "example");

  expect(listed.rejected).toEqual([]);
  expect(row).toMatchObject({
    origin: "external",
    capabilities: driver(kit).capabilities,
    binary: FAKE,
    available: true,
  });
});

test("a thread on the example answers through the echo wire", async () => {
  const made = ok(await client.thread_create({ harness: "example", prompt: "hello" }));
  const read = ok(await client.thread_read({ thread: made.thread.thread, wait_ms: WAIT_MS }));
  expect(read.turn).toMatchObject({ status: "success", response: "echo: hello" });
});

test(
  "the conformance command fails no clause and leaves the print driver's three unclaimed",
  async () => {
    const bun = Bun.which("bun") ?? "bun";
    const child = Bun.spawn([bun, "conformance.ts", "--driver", EXAMPLE, "--binary", FAKE], {
      cwd: SCRIPTS,
      env: testEnv(rig),
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });

    const [out, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);

    const verdicts = out
      .trim()
      .split("\n")
      .map((line) => line.split(" ", 2));
    expect(code).toBe(0);
    expect(verdicts).toHaveLength(15);
    expect(verdicts.filter(([, verdict]) => verdict === "fail")).toEqual([]);
    expect(verdicts.filter(([, verdict]) => verdict === "not_claimed")).toEqual([
      ["C07-STEER", "not_claimed"],
      ["C08-LATE", "not_claimed"],
      ["C11-READY", "not_claimed"],
    ]);
  },
  KIT_MS,
);

test("a copy of another contract version is rejected with its path and cannot be created", async () => {
  const folder = join(rig.base, "future");
  mkdirSync(folder);
  const copy = join(folder, "driver-example.ts");
  const source = readFileSync(EXAMPLE, "utf8");
  writeFileSync(copy, source.replaceAll("contract_version: 1", "contract_version: 2"));
  const future = clientOver(folder);

  const listed = ok(await future.harnesses());
  const created = await future.thread_create({ harness: "example", prompt: "hello" });

  expect(listed.rejected).toEqual([{ path: copy, reason: expect.stringContaining("2 is not 1") }]);
  expect(created.kind === "error" ? created.error.code : created.kind).toBe("invalid_arguments");
});

// Only a checkout holds the references folder; a copy of scripts/ alone has no recipe to check.
test.skipIf(!existsSync(RECIPE))(
  "every code block of the recipe is a verbatim part of a file this test runs",
  () => {
    const sources = [EXAMPLE, import.meta.path, FAKE].map((path) => readFileSync(path, "utf8"));

    const blocks = [...readFileSync(RECIPE, "utf8").matchAll(/^```\w*\n([\s\S]*?)^```$/gm)].map(
      (match) => match[1] ?? "",
    );

    expect(blocks.length).toBeGreaterThan(0);
    expect(blocks.filter((block) => !sources.some((source) => source.includes(block)))).toEqual([]);
  },
);
