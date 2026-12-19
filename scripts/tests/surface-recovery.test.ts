import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pinnedSurface } from "../src/core/drivers/drivers.ts";
import { claimKey, fingerprint } from "../src/core/receipts/idempotency.ts";
import { ThreadId } from "../src/core/primitives/ids.ts";
import { ok, quiet } from "./support/client.ts";
import { makeReach } from "./support/reach.ts";
import { surfaceRig, errorOf } from "./support/surface-rig.ts";

// A pid whose process exited and was reaped (its holder is gone, whatever it recorded).
const exitedPid = async (): Promise<number> => {
  const done = Bun.spawn(["true"]);
  await done.exited;
  return done.pid;
};

const { rig, envWith, client } = surfaceRig();

test("a create forwarded to another machine carries the caller's env_given", async () => {
  const reach = makeReach(rig(), "ssh");
  const drivers = envWith()["FAP_DRIVERS_PATH"] ?? "";
  const caller = reach.client({ FAP_DRIVERS_PATH: drivers, FAP_DRIVERS_ECHO_T_SHARED: "1" });

  ok(await caller.device("far-box").thread_create({ harness: "echo-t" }));
  const there = ok(await reach.there.thread_list({ all_scope: true }));

  // On the far side the shared surface refuses a caller given env, as it would here.
  expect(there.threads.map((thread) => ("surface" in thread ? thread.surface : "?"))).toEqual([
    "print",
  ]);
});

test("an env-given client's discovery on another machine never reaches a shared surface", async () => {
  const reach = makeReach(rig(), "ssh");
  const log = join(rig().base, "far-asked.log");
  const drivers = envWith()["FAP_DRIVERS_PATH"] ?? "";
  const caller = reach.client({
    FAP_DRIVERS_PATH: drivers,
    FAP_DRIVERS_ECHO_T_SHARED: "1",
    FAP_DRIVERS_ECHO_T_ASKED: log,
  });

  const models = await caller.device("far-box").models({ harness: "echo-t" });
  const listed = ok(await caller.device("far-box").harnesses({ account: true }));
  const row = listed.harnesses.find((each) => each.id === "echo-t");

  expect(errorOf(models)).toMatchObject({ code: "unsupported" });
  expect(row?.surfaces?.[0]).toMatchObject({ id: "live", reason: "env_not_shared" });
  expect(row).not.toHaveProperty("account");
  expect(existsSync(log)).toBe(false);
});

test("a forwarded call that does not say whether its caller had env is refused as outdated", async () => {
  const bun = Bun.which("bun") ?? "bun";
  const child = Bun.spawn(
    [
      bun,
      join(import.meta.dir, "..", "cli.ts"),
      "call",
      "harnesses",
      "--device",
      "local",
      "--forwarded",
    ],
    { env: envWith(), stdin: new Blob(["{}"]), stdout: "pipe", stderr: "ignore" },
  );
  const answer: unknown = JSON.parse(await new Response(child.stdout).text());
  await child.exited;

  expect(answer).toMatchObject({
    kind: "error",
    error: { code: "invalid_arguments", details: { reason: "caller_outdated" } },
  });
});

test("a record written with no surface key, as the agy importer writes it, opens on agy's legacy surface", async () => {
  const pin = { id: "agy", origin: "builtin" as const, contract_version: 1 as const };
  const at = "2026-11-26T00:00:00.000Z";
  const record = {
    thread: ThreadId(crypto.randomUUID()),
    name: "imported",
    harness: "agy",
    driver: pin,
    cwd: rig().base,
    workspace: rig().base,
    model: "m",
    permission_preset: "full-access" as const,
    add_dirs: [],
    extra_args: [],
    handed_skills: 0,
    memory_dirs: [],
    created_at: at,
    updated_at: at,
  };

  const opened = await pinnedSurface(record);

  expect("surface" in opened ? opened.surface.id : opened.reason).toBe("default");
});

test("the plain call an older skill forwards is refused rather than read as no env", async () => {
  const bun = Bun.which("bun") ?? "bun";
  const child = Bun.spawn(
    [bun, join(import.meta.dir, "..", "cli.ts"), "call", "harnesses", "--device", "local"],
    { env: envWith(), stdin: new Blob(['{"account":true}']), stdout: "pipe", stderr: "ignore" },
  );
  const answer: unknown = JSON.parse(await new Response(child.stdout).text());
  await child.exited;

  expect(answer).toMatchObject({
    kind: "error",
    error: { details: { reason: "caller_outdated" } },
  });
});

test("a keyed fork whose maker died mid-copy hands its retry a still-marked claim", async () => {
  const call = { op: "thread_create", key: "k-fork", params: { fork_from: "x" } };
  const state = join(rig().base, "keyed");
  const slotFile = join(
    state,
    "idempotency",
    `${new Bun.CryptoHasher("sha256").update(`${call.op}\n${call.key}`).digest("hex")}.json`,
  );
  mkdirSync(join(state, "idempotency"), { recursive: true });
  // A holder that is gone: a process that exited and was reaped.
  writeFileSync(
    slotFile,
    JSON.stringify({
      pending: await exitedPid(),
      started_at: "never",
      fingerprint: fingerprint(call),
      forking: true,
    }),
  );

  // The claim is taken over still marked: the create may only return a published thread.
  expect(await claimKey(state, call)).toEqual({ kind: "mine", forking: true });
});

test("a thread read through device(name) shows the surface it runs on", async () => {
  const reach = makeReach(rig(), "ssh");
  const drivers = envWith()["FAP_DRIVERS_PATH"] ?? "";
  const far = reach.client({ FAP_DRIVERS_PATH: drivers }).device("far-box");

  const made = ok(await far.thread_create({ harness: "echo-t" }));
  const listed = ok(await far.thread_list({ all_scope: true }));

  expect("surface" in made.thread ? made.thread.surface : undefined).toBe("live");
  // A device row carries that machine's view, decoded with its surface.
  expect(listed.threads.map((row) => ("view" in row ? row.view?.surface : undefined))).toEqual([
    "live",
  ]);
});

const forkCopies = (): number =>
  existsSync(join(rig().base, "fake.ndjson"))
    ? readFileSync(join(rig().base, "fake.ndjson"), "utf8")
        .split("\n")
        .filter((line) => line.includes('"kind":"fork"')).length
    : 0;

test("a keyed fork whose reply was lost after the copy refuses its retry and copies once", async () => {
  const harness = client();
  const source = ok(await harness.thread_create({ harness: "echo-t", prompt: "hello" }));
  await quiet(harness, source.thread.thread);
  const throwing = client({ ECHO_T_FORK_THROW: "switched-on" });
  const params = { harness: "echo-t", fork_from: source.thread.thread, idempotency_key: "k-lost" };

  const first = await throwing.thread_create(params);
  const retry = await harness.thread_create(params);

  expect(errorOf(first)).toMatchObject({
    details: { reason: "fork_indeterminate" },
    next_action: expect.stringMatching(/do not fork again/i),
  });
  expect(errorOf(retry)).toMatchObject({ details: { reason: "fork_indeterminate" } });
  expect(forkCopies()).toBe(1);
});

test("a keyed fork whose maker died after publishing answers its retry with that thread", async () => {
  const harness = client();
  const source = ok(await harness.thread_create({ harness: "echo-t", prompt: "hello" }));
  await quiet(harness, source.thread.thread);
  const params = { harness: "echo-t", fork_from: source.thread.thread, idempotency_key: "k-pub" };
  const made = ok(await harness.thread_create(params));
  // The maker died between publishing the thread and recording its key: the slot still holds
  // its marked claim, under a process that is gone.
  const call = { op: "thread_create", key: "k-pub", params: { ...params, origin: undefined } };
  const slotFile = join(
    rig().base,
    "state",
    "idempotency",
    `${new Bun.CryptoHasher("sha256").update(`${call.op}\n${call.key}`).digest("hex")}.json`,
  );
  const stored: unknown = JSON.parse(readFileSync(slotFile, "utf8"));
  const print =
    typeof stored === "object" && stored !== null ? Reflect.get(stored, "fingerprint") : undefined;
  writeFileSync(
    slotFile,
    JSON.stringify({
      pending: await exitedPid(),
      started_at: "never",
      fingerprint: print,
      forking: true,
    }),
  );

  const retry = ok(await harness.thread_create(params));

  expect(retry.thread.thread).toBe(made.thread.thread);
  expect(forkCopies()).toBe(1);
});
