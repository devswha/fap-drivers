import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { driverFolder } from "../conformance.ts";
import { connect } from "../sdk.ts";
import { clientOf } from "../src/connect.ts";
import { resolveSettings } from "../src/core/env-secrets/env.ts";
import { isRecord } from "../src/core/disk/files.ts";
import { ok, quiet, testEnv } from "./support/client.ts";
import { surfaceRig, ECHO_T, errorOf } from "./support/surface-rig.ts";

const CLI = join(import.meta.dir, "..", "cli.ts");
const { rig, envWith, client } = surfaceRig();

test("a thread runs on the first usable surface, which thread.json names", async () => {
  const harness = client();
  const made = ok(await harness.thread_create({ harness: "echo-t", prompt: "hello" }));
  await quiet(harness, made.thread.thread);
  const read = ok(await harness.thread_read({ thread: made.thread.thread }));
  const dir = join(rig().base, "state", "threads", made.thread.thread);
  const record: unknown = JSON.parse(readFileSync(join(dir, "thread.json"), "utf8"));

  expect(made.thread.surface).toBe("live");
  expect(record).toMatchObject({ surface: "live" });
  expect(read.turn).toMatchObject({ status: "success" });
  // The runner opened the recorded surface (the rpc wire), not the driver's own print fields.
  expect(
    rig()
      .fake()
      .filter((line) => line.kind === "launch")
      .map((line) => line.argv[0]),
  ).toEqual(["rpc"]);
});

test("models() reads the first usable surface that lists, though its names stay free", async () => {
  const listed = ok(await client().models({ harness: "echo-t" }));

  expect(listed.models.map((model) => model.id)).toEqual(["m1", "m2"]);
});

test("a client handed an env is refused a thread pinned to a shared server, and nothing starts", async () => {
  const env = {
    ...envWith(),
    FAP_DRIVERS_PATH: driverFolder(ECHO_T, "driverShared", join(rig().base, "shared-drivers")),
  };
  const own = clientOf({ ...resolveSettings({ env, home: rig().base }), env_given: false });
  const given = connect({ env, home: rig().base });
  const made = ok(await own.thread_create({ harness: "echo-t" }));
  const thread = made.thread.thread;

  const sent = await given.thread_send({ thread, message: "hello" });
  const stopped = await given.thread_interrupt({ thread });
  const view = ok(await own.thread_read({ thread }));

  expect(made.thread.surface).toBe("live");
  for (const refused of [sent, stopped]) {
    expect(errorOf(refused)).toMatchObject({
      code: "unsupported",
      details: { reason: "env_not_shared", surface: "live" },
    });
  }
  expect(view.thread).toMatchObject({ surface: "live", turns: 0 });
  expect(rig().fake()).toEqual([]);
});

test("a surface that is not usable is skipped for the next one", async () => {
  const made = ok(
    await client({ FAP_DRIVERS_ECHO_T_LIVE_OFF: "1" }).thread_create({ harness: "echo-t" }),
  );

  expect(made.thread.surface).toBe("print");
});

test("a client handed an env never gets a shared-server surface", async () => {
  const harness = client({ FAP_DRIVERS_ECHO_T_SHARED: "1" });
  const made = ok(await harness.thread_create({ harness: "echo-t" }));
  const row = ok(await harness.harnesses()).harnesses.find((each) => each.id === "echo-t");

  expect(harness.settings.env_given).toBe(true);
  expect(made.thread.surface).toBe("print");
  expect(row?.surfaces?.[0]).toMatchObject({ id: "live", available: false });
  expect(row?.surfaces?.[0]?.reason).toBe("env_not_shared");
});

test("an unknown forced surface is refused with every surface's reason", async () => {
  const refused = await client().thread_create({ harness: "echo-t", surface: "nope" });

  expect(errorOf(refused)).toMatchObject({
    code: "unsupported",
    details: {
      surface: "nope",
      surfaces: [
        { id: "live", reason: "not_requested" },
        { id: "print", reason: "not_requested" },
      ],
    },
  });
});

test("a forced surface that cannot run is refused, never replaced", async () => {
  const harness = client({ FAP_DRIVERS_ECHO_T_LIVE_OFF: "1" });
  const refused = await harness.thread_create({ harness: "echo-t", surface: "live" });
  const listed = ok(await harness.thread_list({ all_scope: true }));

  expect(errorOf(refused)).toMatchObject({
    code: "unsupported",
    details: {
      surface: "live",
      surfaces: [
        { id: "live", reason: "switched_off", next_action: "Unset it." },
        { id: "print", reason: "not_requested" },
      ],
    },
  });
  expect(listed.threads).toEqual([]);
});

test("a row takes the first available surface's capabilities and, when asked, its sign-in", async () => {
  const harness = client();
  const plain = ok(await harness.harnesses()).harnesses.find((each) => each.id === "echo-t");
  const signed = ok(await harness.harnesses({ account: true })).harnesses.find(
    (each) => each.id === "echo-t",
  );

  expect(plain?.surfaces?.map((each) => [each.id, each.available])).toEqual([
    ["live", true],
    ["print", true],
  ]);
  expect(plain?.capabilities).toMatchObject({ steer: true, fork: true, account: true });
  expect(plain).not.toHaveProperty("account");
  expect(signed?.account).toEqual({ signed_in: true, kind: "api_key" });
});

test("cli.ts harnesses --account adds the sign-in state wherever the flag stands", async () => {
  const accountOf = async (...words: string[]): Promise<unknown> => {
    const child = Bun.spawn([process.execPath, CLI, "harnesses", ...words], {
      env: envWith(),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout] = await Promise.all([new Response(child.stdout).text(), child.exited]);
    const listed: unknown = JSON.parse(stdout);
    const rows = isRecord(listed) && Array.isArray(listed["harnesses"]) ? listed["harnesses"] : [];
    const row: unknown = rows.find((each) => isRecord(each) && each["id"] === "echo-t");
    return isRecord(row) ? row["account"] : "no echo-t row";
  };

  const asked = { alone: await accountOf("--account"), plain: await accountOf() };

  expect(asked).toEqual({ alone: { signed_in: true, kind: "api_key" }, plain: undefined });
});

test("a driver without surfaces keeps its promptless create and its refusal at send", async () => {
  const harness = connect({ env: testEnv(rig()), home: rig().base });
  const made = ok(await harness.thread_create({ harness: "unlocated" }));
  const sent = await harness.thread_send({ thread: made.thread.thread, message: "hello" });
  const view = ok(await harness.thread_read({ thread: made.thread.thread }));

  expect(made.thread).toMatchObject({ surface: "default", status: "idle", turns: 0 });
  expect(errorOf(sent)).toMatchObject({ code: "harness_unavailable" });
  expect(view.thread).toMatchObject({ turns: 0, queued: 0 });
});

test("when no surface can run, a promptless create records the driver's own surface", async () => {
  const env = {
    ...envWith(),
    FAP_DRIVERS_PATH: driverFolder(ECHO_T, "driverUnlocated", join(rig().base, "unlocated")),
  };
  const made = ok(await connect({ env, home: rig().base }).thread_create({ harness: "echo-t" }));

  expect(made.thread.surface).toBe("print");
});

test("a client given env never asks a shared surface for models or the sign-in", async () => {
  const log = join(rig().base, "asked.log");
  const harness = client({ FAP_DRIVERS_ECHO_T_SHARED: "1", FAP_DRIVERS_ECHO_T_ASKED: log });

  const models = await harness.models({ harness: "echo-t" });
  const row = ok(await harness.harnesses({ account: true })).harnesses.find(
    (each) => each.id === "echo-t",
  );

  expect(errorOf(models)).toMatchObject({
    code: "unsupported",
    details: {
      surfaces: [
        { id: "live", reason: "env_not_shared" },
        { id: "print", reason: "models_unlisted" },
      ],
    },
  });
  expect(row).not.toHaveProperty("account");
  expect(existsSync(log)).toBe(false);
});

test("a forced surface is the only one probed", async () => {
  const log = join(rig().base, "probed.log");
  const env = { ...envWith(), FAP_DRIVERS_ECHO_T_PROBED: log };
  const made = ok(
    await connect({ env, home: rig().base }).thread_create({ harness: "echo-t", surface: "print" }),
  );

  expect(made.thread.surface).toBe("print");
  expect(existsSync(log)).toBe(false);
});

test("a prompted create never falls back to a surface that refused it", async () => {
  const env = {
    ...envWith(),
    FAP_DRIVERS_PATH: driverFolder(ECHO_T, "driverUnlocated", join(rig().base, "unlocated-p")),
  };
  const refused = await connect({ env, home: rig().base }).thread_create({
    harness: "echo-t",
    prompt: "hello",
  });

  expect(errorOf(refused)).toMatchObject({ code: "unsupported" });
});

test("a driver that declares one surface keeps that surface's refusal for a prompted create", async () => {
  const env = {
    ...envWith({ FAP_DRIVERS_ECHO_T_LIVE_OFF: "1" }),
    FAP_DRIVERS_PATH: driverFolder(ECHO_T, "driverSolo", join(rig().base, "solo")),
  };
  const refused = await connect({ env, home: rig().base }).thread_create({
    harness: "echo-t",
    prompt: "hi",
  });

  expect(errorOf(refused)).toMatchObject({
    code: "unsupported",
    details: { surfaces: [{ id: "live", reason: "switched_off" }] },
  });
});

test("an env-given client never records, nor runs a hook of, a shared surface as its fallback", async () => {
  const log = join(rig().base, "shared-default.log");
  const env = {
    ...envWith({ FAP_DRIVERS_ECHO_T_ASKED: log }),
    FAP_DRIVERS_PATH: driverFolder(
      ECHO_T,
      "driverSharedDefault",
      join(rig().base, "shared-default"),
    ),
  };
  const refused = await connect({ env, home: rig().base }).thread_create({ harness: "echo-t" });

  expect(errorOf(refused)).toMatchObject({ code: "unsupported" });
  expect(existsSync(log)).toBe(false);
});
