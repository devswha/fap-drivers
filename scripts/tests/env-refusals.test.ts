import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { connect } from "../sdk.ts";
import { ok, quietAll, testEnv } from "./support/client.ts";
import { makeReach, type Reach } from "./support/reach.ts";
import { makeRig, type Rig } from "./support/rig.ts";
import { toolsWith } from "./support/thread-tools.ts";

// A call whose handed names (connect({ env })) its child would not get is refused before anything
// is created or queued, naming them: an omo session through the thread tools or the omo CLI, a
// name of omo's own namespaces, and a name the driver scrubs from its child.

let rig: Rig;
let reach: Reach;

beforeEach(() => {
  rig = makeRig();
  reach = makeReach(rig, "hc");
});

afterEach(async () => {
  rig.release();
  await quietAll(reach.there);
  await quietAll(reach.client());
  rig.dispose();
});

const OMO = join(import.meta.dir, "support", "fake-omo.ts");
const RELAY_DEVICE = "00000000000040008000000000000002";

const refusedFor = (reason: string, names: readonly string[]) => ({
  kind: "error",
  error: { code: "unsupported", details: { reason, names } },
});

test("names in connect({ env }) for an omo thread of the thread tools are refused before the tools are asked", async () => {
  const asked: Record<string, unknown>[] = [];
  const env = { ...testEnv(rig), HARNESS_TEST_TOKEN: "synthetic-token-value" };
  const client = connect({ env, home: rig.base, tools: toolsWith(asked) });

  const refused = await client.thread_create({ harness: "omo", prompt: "hi" });

  expect(refused).toMatchObject({
    kind: "error",
    error: { code: "unsupported", details: { reason: "env_relay", names: ["HARNESS_TEST_TOKEN"] } },
  });
  expect(asked).toEqual([]);
});

test("a send with names in connect({ env }) to an omo thread of the thread tools is refused before the tools are asked", async () => {
  const asked: Record<string, unknown>[] = [];
  const plain = connect({ env: testEnv(rig), home: rig.base, tools: toolsWith(asked) });
  ok(await plain.thread_create({ harness: "omo", name: "tooled" }));
  const env = { ...testEnv(rig), HARNESS_TEST_TOKEN: "synthetic-token-value" };
  const handed = connect({ env, home: rig.base, tools: toolsWith(asked) });

  const refused = await handed.thread_send({
    thread: "01a21400-0000-7000-8000-0000000000a1",
    message: "hi",
  });

  expect(refused).toMatchObject({
    kind: "error",
    error: { code: "unsupported", details: { reason: "env_relay", names: ["HARNESS_TEST_TOKEN"] } },
  });
  expect(asked.map((call) => call["op"])).toEqual(["thread_create"]);
});

test("a name of omo's own namespaces handed explicitly is refused, never withheld", async () => {
  const plain = reach.client();
  const created = ok(await plain.thread_create({ harness: "echo", prompt: "plain" }));
  const handed = reach.client({ OMO_APP_KEY: "k", PI_APP_MODE: "" });

  const here = await handed.thread_create({ harness: "echo", prompt: "here" });
  const there = await handed.device("far-box").thread_create({ harness: "echo", prompt: "far" });
  const sent = await handed.thread_send({ thread: created.thread.thread, message: "again" });
  const after = ok(await plain.thread_list({}));

  for (const refused of [here, there, sent]) {
    expect(refused).toMatchObject({
      kind: "error",
      error: {
        code: "unsupported",
        details: { reason: "env_reserved", names: ["OMO_APP_KEY", "PI_APP_MODE"] },
      },
    });
  }
  expect(after.threads.map((row) => row.thread)).toEqual([created.thread.thread]);
});

test("a value in connect({ env }) that is not a string is refused by name, never echoed", async () => {
  const plain = reach.client();
  const created = ok(await plain.thread_create({ harness: "echo", prompt: "plain" }));
  const secret = "synthetic-".repeat(4);
  // A JavaScript caller can hand anything: an entry read from a vault whole, a number.
  const extra: Record<string, string> = {};
  Reflect.set(extra, "HARNESS_TEST_TOKEN", { access_token: secret });
  Reflect.set(extra, "HARNESS_TEST_PORT", 48151623);
  const handed = reach.client(extra);

  const here = await handed.thread_create({ harness: "echo", prompt: "here" });
  const there = await handed.device("far-box").thread_create({ harness: "echo", prompt: "far" });
  const sent = await handed.thread_send({ thread: created.thread.thread, message: "again" });
  const after = ok(await plain.thread_list({}));

  for (const refused of [here, there, sent]) {
    expect(refused).toMatchObject({
      kind: "error",
      error: {
        code: "invalid_arguments",
        details: { reason: "env_not_string", names: ["HARNESS_TEST_PORT", "HARNESS_TEST_TOKEN"] },
      },
    });
    expect(JSON.stringify(refused)).not.toContain(secret);
    expect(JSON.stringify(refused)).not.toContain("48151623");
  }
  expect(after.threads.map((row) => row.thread)).toEqual([created.thread.thread]);
});

test("an omo relay thread, whose session the omo CLI opens on the device, refuses handed names", async () => {
  const env = { ...testEnv(rig), FAP_DRIVERS_RELAY_POLL_MS: "0" };
  const plain = connect({ env, home: rig.base, bins: { omo: OMO } });
  const handed = connect({
    env: { ...env, HARNESS_TEST_TOKEN: "synthetic-token-value" },
    home: rig.base,
    bins: { omo: OMO },
  });
  const created = ok(
    await plain.device(RELAY_DEVICE).thread_create({ harness: "omo", name: "relayed" }),
  );

  const made = await handed.device(RELAY_DEVICE).thread_create({ harness: "omo", prompt: "hi" });
  const sent = await handed.thread_send({ thread: created.thread.thread, message: "hi" });
  const after = ok(await plain.thread_list({}));

  for (const refused of [made, sent]) {
    expect(refused).toMatchObject({
      kind: "error",
      error: {
        code: "unsupported",
        details: { reason: "env_relay", names: ["HARNESS_TEST_TOKEN"] },
      },
    });
  }
  expect(after.threads.find((row) => row.thread === created.thread.thread)).toMatchObject({
    turns: 0,
  });
  expect(after.threads).toHaveLength(1);
});

test("a send whose idempotency key already answered is refused when it now hands names over", async () => {
  const env = { ...testEnv(rig), FAP_DRIVERS_RELAY_POLL_MS: "0" };
  const plain = connect({ env, home: rig.base, bins: { omo: OMO } });
  const handed = connect({
    env: { ...env, APP_TOKEN: "synthetic-token-value" },
    home: rig.base,
    bins: { omo: OMO },
  });
  const created = ok(
    await plain.device(RELAY_DEVICE).thread_create({ harness: "omo", name: "relayed" }),
  );
  const send = { thread: created.thread.thread, message: "same", idempotency_key: "replay" };
  ok(await plain.thread_send(send));

  const replayed = await handed.thread_send(send);

  expect(replayed).toMatchObject(refusedFor("env_relay", ["APP_TOKEN"]));
});

test("names a driver scrubs from its child, or a certificate path the child drops, are refused", async () => {
  const plain = reach.client();
  const scrubbed = reach.client({ ECHO_SECRET_DEMO: "synthetic" });
  const certless = reach.client({ SSL_CERT_FILE: join(rig.base, "no-such-cert.pem") });
  const created = ok(await plain.thread_create({ harness: "echo", prompt: "plain" }));

  const here = await scrubbed.thread_create({ harness: "echo", prompt: "here" });
  const there = await scrubbed.device("far-box").thread_create({ harness: "echo", prompt: "far" });
  const sent = await scrubbed.thread_send({ thread: created.thread.thread, message: "again" });
  const cert = await certless.thread_create({ harness: "echo", prompt: "cert" });
  const after = ok(await plain.thread_list({}));

  for (const refused of [here, there, sent]) {
    expect(refused).toMatchObject(refusedFor("env_scrubbed", ["ECHO_SECRET_DEMO"]));
  }
  expect(cert).toMatchObject(refusedFor("env_scrubbed", ["SSL_CERT_FILE"]));
  expect(after.threads.map((row) => row.thread)).toEqual([created.thread.thread]);
});
// A skill from before the envelope: its call reads stdin as the parameters themselves.
const OLDER_CLI = [
  `import { ops } from ${JSON.stringify(join(import.meta.dir, "..", "src/ops/index.ts"))};`,
  `import { settle } from ${JSON.stringify(join(import.meta.dir, "..", "src/core/primitives/result.ts"))};`,
  "const json = JSON.parse((await Bun.stdin.text()) || '{}');",
  "const result = await settle(async () => ({ params: ops.thread_create.parse(json) }));",
  "console.log(JSON.stringify(result));",
].join("\n");

test("a device whose skill predates the envelope refuses a create with handed names", async () => {
  const skill = join(reach.far, ".agents", "skills", "fap-drivers");
  unlinkSync(skill);
  mkdirSync(join(skill, "scripts"), { recursive: true });
  writeFileSync(join(skill, "scripts", "cli.ts"), OLDER_CLI);
  const handed = reach.client({ HARNESS_TEST_TOKEN: "synthetic-token-value" }).device("far-box");

  const made = await handed.thread_create({ harness: "echo", prompt: "far" });

  expect(made).toMatchObject({
    kind: "error",
    error: {
      code: "unsupported",
      details: { device: "far-box", reason: "env_unsupported", names: ["HARNESS_TEST_TOKEN"] },
    },
  });
});
