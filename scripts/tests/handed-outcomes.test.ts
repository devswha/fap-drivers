import { afterEach, beforeEach, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";
import { KIT_ENV } from "../src/conformance/protocol.ts";
import { waitForFile } from "../src/core/disk/files.ts";
import { ok, quietAll, quietAllWith, WAIT_MS } from "./support/client.ts";
import { makeReach, type Reach } from "./support/reach.ts";
import { noProcfs } from "./support/ps-gate.ts";
import { makeRig, type Rig } from "./support/rig.ts";

let rig: Rig;
let reach: Reach | undefined;

beforeEach(() => {
  rig = makeRig();
});

afterEach(async () => {
  try {
    rig.release();
    if (reach !== undefined) await quietAllWith(reach.there, AbortSignal.timeout(WAIT_MS));
    reach = undefined;
  } finally {
    try {
      rig.dispose();
    } finally {
      rig.restoreEnv();
    }
  }
});

const NAME = "HARNESS_TEST_COLOR";
const hash = (value: string) => new Bun.CryptoHasher("sha256").update(value).digest("hex");
const refusedFor = (reason: string, names: readonly string[]) => ({
  kind: "error",
  error: { code: "unsupported", details: { reason, names } },
});

const cleanReach = (): Reach => {
  rig.set("FAKE_HC_CLEAN_ENV", "1");
  reach = makeReach(rig, "hc");
  return reach;
};

const barrier = async (name: string) => {
  const path = join(rig.base, name);
  expect(await Bun.spawn(["mkfifo", path]).exited).toBe(0);
  return {
    path,
    open: async () => {
      const writer = await open(path, "w");
      await writer.writeFile("go\n");
      await writer.close();
    },
  };
};

const farThread = async (through: Reach) => {
  const row = ok(await through.there.here.thread_list({ all_scope: true })).threads[0];
  if (row === undefined) throw new Error("the far side holds no thread");
  return row.thread;
};

test("a create whose runner gets no private folder on the device is refused by name and leaves no thread", async () => {
  const through = makeReach(rig, "hc");
  reach = through;
  const absent = join(rig.base, "absent-dir");
  const client = through
    .client({ TMPDIR: absent, [NAME]: "synthetic-violet-value" })
    .device("far-box");

  const refused = await client.thread_create({ harness: "echo", prompt: "hello" });
  const rows = ok(await through.there.here.thread_list({ all_scope: true })).threads;

  expect(refused).toMatchObject(refusedFor("env_not_applied", [NAME]));
  expect(rows).toEqual([]);
});

test("a send accepted while another launch fails is answered by a runner, not left queued", async () => {
  const through = cleanReach();
  const { thread } = ok(
    await through.client().device("far-box").thread_create({ harness: "echo", name: "idle" }),
  ).thread;
  const entered = join(rig.base, "setup-entered");
  const release = await barrier("setup-release");
  const PATH = through.program(
    "mkfifo",
    `if [ ! -e '${entered}' ]; then : > '${entered}'; read -r go < '${release.path}'; fi\nexit 1`,
  );
  const sender = through.client({ PATH, [NAME]: "synthetic-violet-value" }).device("far-box");

  const first = sender.thread_send({ thread, message: "first" });
  expect(await waitForFile(entered, WAIT_MS)).toBe(true);
  const far = await farThread(through);
  const turns = join(through.far, ".local", "state", "fap-drivers", "threads", far, "turns");
  const second = through
    .client({ [NAME]: "synthetic-violet-value" })
    .device("far-box")
    .thread_send({
      thread,
      message: "second",
    });
  const slot = join(turns, "t0002");
  let queued: boolean;
  try {
    queued =
      (await waitForFile(slot, WAIT_MS)) &&
      (await waitForFile(join(slot, "request.json"), WAIT_MS));
  } finally {
    await release.open();
  }
  const [refused, accepted] = await Promise.all([first, second]);
  await quietAll(through.there);
  const read = ok(await through.there.thread_read({ thread: far, all_scope: true }));

  expect(queued).toBe(true);
  expect(accepted).toMatchObject({ kind: "ok", turn_id: "t0002" });
  expect(read.turn).toMatchObject({
    turn_id: "t0002",
    status: "success",
    response: "echo: second",
  });
  expect(refused).toMatchObject(refusedFor("env_not_applied", [NAME]));
});

test("a keyed replay with other values is refused by name, never answered with the first call's receipt", async () => {
  const through = cleanReach();
  const far = (extra: Record<string, string>) => through.client(extra).device("far-box");
  const { thread } = ok(await far({}).thread_create({ harness: "echo" })).thread;
  const keyed = { thread, message: `env-hash ${NAME}`, idempotency_key: "shared-key" };
  const hold = { [KIT_ENV.mode]: "hold", [KIT_ENV.hold]: rig.held.slice(0, -".held".length) };
  ok(await far({ ...hold, [NAME]: "synthetic-blue-value" }).thread_send(keyed));
  expect(await waitForFile(rig.held, WAIT_MS)).toBe(true);

  const answered = await far({ [NAME]: "synthetic-green-value" }).thread_send(keyed);
  rig.release();
  await quietAll(through.there);
  const dir = join(through.far, ".local", "state", "fap-drivers", "threads");
  const result = join(dir, await farThread(through), "turns", "t0001", "result.json");

  expect(answered).toMatchObject(refusedFor("env_changed_while_running", [NAME]));
  expect(JSON.parse(readFileSync(result, "utf8"))).toMatchObject({
    status: "success",
    response: `echo: ${hash("synthetic-blue-value")}`,
  });
}, 60_000);

test("a live steer that saw an idle thread is not answered with another sender's runner", async () => {
  // The sender is held at its key claim's `ps`: both machines read identities through `ps`.
  for (const [name, value] of Object.entries(noProcfs(rig.base))) rig.set(name, value);
  const through = cleanReach();
  const echo = JSON.stringify(join(import.meta.dir, "support", "echo-driver.ts"));
  writeFileSync(
    join(rig.base, "drivers", "echo-rpc.ts"),
    `export { driverRpc as driver } from ${echo};\n`,
  );
  const far = (extra: Record<string, string>) => through.client(extra).device("far-box");
  const { thread } = ok(await far({}).thread_create({ harness: "echo-rpc" })).thread;
  const entered = join(rig.base, "key-claim-entered");
  const release = await barrier("key-claim-release");
  const ps = Bun.which("ps");
  if (ps === null) throw new Error("no ps on PATH");
  const PATH = through.program(
    "ps",
    `if [ ! -e '${entered}' ]; then : > '${entered}'; read -r go < '${release.path}'; fi\nexec '${ps}' "$@"`,
  );
  const keyed = { thread, message: `env-hash ${NAME}`, idempotency_key: "shared-key" };
  const steer = {
    thread,
    message: "steered",
    delivery: "steer" as const,
    idempotency_key: "own-key",
  };
  const hold = { [KIT_ENV.mode]: "hold", [KIT_ENV.hold]: rig.held.slice(0, -".held".length) };

  const green = far({ PATH, [NAME]: "synthetic-green-value" }).thread_send(steer);
  expect(await waitForFile(entered, WAIT_MS)).toBe(true);
  const blue = far({ ...hold, [NAME]: "synthetic-blue-value" });
  ok(await blue.thread_send(keyed));
  expect(await waitForFile(rig.held, WAIT_MS)).toBe(true);
  await release.open();
  const answered = await green;
  rig.release();
  await quietAll(through.there);
  const dir = join(through.far, ".local", "state", "fap-drivers", "threads");
  const result = join(dir, await farThread(through), "turns", "t0001", "result.json");
  const first: unknown = JSON.parse(readFileSync(result, "utf8"));

  expect(answered).toMatchObject(refusedFor("env_changed_while_running", [NAME]));
  expect(first).toMatchObject({
    status: "success",
    response: `echo: ${hash("synthetic-blue-value")}`,
  });
});
