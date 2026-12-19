import { afterEach, beforeEach, expect, test } from "bun:test";
import { join } from "node:path";
import { runConformance } from "../conformance.ts";
import { connect, type Harness } from "../sdk.ts";
import { driver } from "../src/drivers/omp.ts";
import { ok, quiet, quietAll, testEnv } from "./support/client.ts";
import { makeRig, type Rig } from "./support/rig.ts";

const FAKE_OMP = join(import.meta.dir, "support", "fake-omp.ts");
const UPSTREAM_ERROR = "400 Unsupported model: kimi-k3-ultrafast-unlocked";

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

const clientWith = (switches: Readonly<Record<string, string>> = {}): Harness => {
  // The fake's switches are this process's own, so a client is handed none of them.
  for (const [name, value] of Object.entries(switches)) rig.set(name, value);
  const client = connect({
    env: testEnv(rig),
    home: rig.base,
    bins: { omp: FAKE_OMP },
  });
  clients.push(client);
  return client;
};

const launches = () => rig.fake().filter((line) => line.kind === "launch");
const flagOf = (argv: readonly string[] | undefined, name: string) => {
  const at = argv?.indexOf(name) ?? -1;
  return at === -1 ? undefined : argv?.[at + 1];
};

const firstTurn = async (client: Harness) => {
  const { thread } = ok(await client.thread_create({ harness: "omp", prompt: "go" })).thread;
  await quiet(client, thread);
  return ok(await client.thread_read({ thread })).turn;
};

// omp names its session in a `get_state` reply, which the driver asks the moment its child is
// ready, so the ref is stored while the first turn still runs.
test("the omp driver fails no clause and passes both steer clauses", async () => {
  const results = await runConformance(driver, {
    binary: FAKE_OMP,
    state_dir: join(rig.base, "kit"),
    surface: "default",
  });

  const verdict = (clause: string) => results.find((result) => result.clause === clause)?.verdict;
  expect(results.filter((result) => result.verdict === "fail")).toEqual([]);
  expect([verdict("C02-REF"), verdict("C07-STEER"), verdict("C08-LATE")]).toEqual([
    "pass",
    "pass",
    "pass",
  ]);
}, 240_000);

test.each([
  ["full-access", "yolo", ""],
  ["accept-edits", "always-ask", " write Approve bash Deny"],
  ["auto", "always-ask", " write Deny bash Deny"],
  ["read-only", "always-ask", " write Deny bash Deny"],
] as const)(
  "a %s thread runs omp under %s and answers its tool approvals by the preset",
  async (preset, mode, tools) => {
    const client = clientWith();
    const { thread } = ok(
      await client.thread_create({ harness: "omp", prompt: "go", permission_preset: preset }),
    ).thread;
    await quiet(client, thread);
    const turn = ok(await client.thread_read({ thread })).turn;

    expect(flagOf(launches().at(-1)?.argv, "--approval-mode")).toBe(mode);
    expect(turn).toMatchObject({ status: "success" });
    expect(turn?.response?.endsWith(tools)).toBe(true);
  },
);

test("a second runner lifetime resumes the session file with the same prompt appendix", async () => {
  const client = clientWith();
  const { thread } = ok(await client.thread_create({ harness: "omp", prompt: "a" })).thread;
  await quiet(client, thread);
  ok(await client.thread_send({ thread, message: "b" }));
  await quiet(client, thread);

  const read = ok(await client.thread_read({ thread }));

  const [first, second] = launches();
  const appendix = flagOf(first?.argv, "--append-system-prompt");
  expect(appendix ?? "").not.toBe("");
  expect(flagOf(second?.argv, "--append-system-prompt")).toBe(appendix);
  expect(first?.argv).not.toContain("--resume");
  expect(flagOf(second?.argv, "--resume")).toMatch(/_[0-9a-f-]{36}\.jsonl$/);
  expect(second?.argv.slice(0, 2)).toEqual(["--mode", "rpc"]);
  expect(flagOf(second?.argv, "--approval-mode")).toBe("yolo");
  expect(read.turn).toMatchObject({ status: "success", response: "omp: b" });
}, 60_000);

test("an assistant message that stopped with an error is an error turn with the upstream text", async () => {
  const turn = await firstTurn(clientWith({ FAKE_OMP_WIRE: "model_error" }));

  expect(turn).toMatchObject({ status: "error", error: expect.stringContaining(UPSTREAM_ERROR) });
});

test("omp exiting before its prompt result is an error turn naming the exit code", async () => {
  const turn = await firstTurn(clientWith({ FAKE_OMP_EXIT: "7" }));

  expect(turn).toMatchObject({ status: "error", error: expect.stringContaining("code 7") });
});

test("a turn of omp before 18, which ends with agent_end and no prompt_result, ends with its answer", async () => {
  const turn = await firstTurn(clientWith({ FAKE_OMP_WIRE: "v17" }));

  expect(turn).toMatchObject({ status: "success", response: "omp: go" });
});
