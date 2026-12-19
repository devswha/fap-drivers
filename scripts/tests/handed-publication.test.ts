import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { connect } from "../sdk.ts";
import { threadPath } from "../src/core/thread-store/store.ts";
import { waitForFile } from "../src/core/disk/files.ts";
import { ok, quiet, testEnv, WAIT_MS } from "./support/client.ts";
import { makeReach } from "./support/reach.ts";
import { makeRig, type Rig } from "./support/rig.ts";

let rig: Rig;
beforeEach(() => {
  rig = makeRig();
});

test("a keyed steer with colliding content does not reserve a slot on a live runner", async () => {
  rig.hold();
  const env = testEnv(rig);
  const echo = JSON.stringify(join(import.meta.dir, "support", "echo-driver.ts"));
  writeFileSync(
    join(env["FAP_DRIVERS_PATH"] ?? "", "echo-rpc.ts"),
    `export {driverRpc as driver} from ${echo};`,
  );
  const client = connect({ home: rig.base, env: { ...env, [name]: label } });
  const { thread } = ok(await client.thread_create({ harness: "echo-rpc", prompt: "hold" })).thread;
  try {
    expect(await waitForFile(rig.held, WAIT_MS)).toBe(true);
    const steer = await client.thread_send({
      thread,
      message: label,
      delivery: "steer",
      idempotency_key: label,
    });
    expect(steer).toMatchObject(refusal("env_in_arguments"));
    expect(existsSync(join(threadPath(client.settings.stateDir, thread), "turns", "t0002"))).toBe(
      false,
    );
  } finally {
    rig.release();
    await quiet(client, thread);
  }
});
afterEach(() => rig.dispose());

const name = "HARNESS_TEST_COLOR";
const label = "fixture-lavender";
const refusal = (reason: string) => ({
  kind: "error",
  error: { details: { reason, names: [name] } },
});

for (const place of ["local", "device"] as const) {
  test(`${place}: short handovers reach no setter, close or interrupt hook`, async () => {
    const reach = makeReach(rig, "ssh");
    const short = reach.client({ [name]: "violet" });
    const client = place === "local" ? short.here : short.device("fixture");
    const thread = "placeholder";
    const calls = [
      await client.thread_set_model({ thread, model: "m2" }),
      await client.thread_set_reasoning({ thread, level: "low" }),
      await client.thread_interrupt({ thread }),
      await client.thread_close({ thread }),
      await client.models({ harness: "echo" }),
      await client.harnesses(),
    ];
    expect(reach.starts()).toEqual([]);
    for (const call of calls) expect(call).toMatchObject(refusal("env_value_too_short"));
  });
}

test("a value inside the display marker is refused before creation", async () => {
  const client = connect({ home: rig.base, env: { ...testEnv(rig), [name]: "handed value" } });
  expect(await client.thread_create({ harness: "echo" })).toMatchObject({
    kind: "error",
    error: { details: { names: [name] } },
  });
  expect(ok(await client.thread_list()).threads).toEqual([]);
});

// A value that starts with the marker's end, ends with its start or holds it whole could be
// spelled by masked output around a marker, so it is refused like one inside the marker.
for (const value of ["> fixture-tail", "fixture-head <", "a<handed value>b"]) {
  test(`a value crossing a marker edge (${JSON.stringify(value)}) is refused`, async () => {
    const client = connect({ home: rig.base, env: { ...testEnv(rig), [name]: value } });
    expect(await client.thread_create({ harness: "echo" })).toMatchObject(refusal("env_in_marker"));
  });
}

test("input checks inspect actual fields, not JSON separators", async () => {
  const client = connect({ home: rig.base, env: { ...testEnv(rig), [name]: "null,null" } });
  expect(await client.thread_create({ harness: "echo" })).toMatchObject({ kind: "ok" });
});

for (const field of ["prompt", "schema value", "schema key", "key", "extra args"] as const) {
  test(`create rejects ${field} before publishing a record or claiming a key`, async () => {
    const client = connect({ home: rig.base, env: { ...testEnv(rig), [name]: label } });
    const params = {
      harness: "echo",
      ...(field === "prompt" && { prompt: label }),
      ...(field === "schema value" && { json_schema: { description: label } }),
      ...(field === "schema key" && { json_schema: { properties: { [label]: {} } } }),
      ...(field === "key" && { idempotency_key: label }),
      ...(field === "extra args" && { extra_args: [`--color=${label}`] }),
    };
    const made = await client.thread_create(params);
    if (made.kind === "ok" && made.prompt !== undefined) await quiet(client, made.thread.thread);
    expect(made).toMatchObject(refusal("env_in_arguments"));
    expect(ok(await client.thread_list()).threads).toEqual([]);
  });
}

test("metadata and keyed sends refuse caller content before plain-client reads can see it", async () => {
  const env = testEnv(rig);
  const plain = connect({ home: rig.base, env });
  const client = connect({ home: rig.base, env: { ...env, [name]: label } });
  const { thread } = ok(await plain.thread_create({ harness: "echo" })).thread;
  const renamed = await client.thread_rename({ thread, name: label });
  const model = await client.thread_set_model({ thread, model: label });
  const sent = await client.thread_send({ thread, message: label, idempotency_key: label });
  if (sent.kind === "ok") await quiet(plain, thread);
  for (const answer of [renamed, model, sent])
    expect(answer).toMatchObject(refusal("env_in_arguments"));
  expect(ok(await plain.thread_read({ thread })).items).toEqual([]);
  expect(existsSync(join(threadPath(plain.settings.stateDir, thread), "turns", "t0001"))).toBe(
    false,
  );
});
