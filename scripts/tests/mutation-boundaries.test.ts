import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { connect } from "../sdk.ts";
import { waitForFile } from "../src/core/files.ts";
import { loadPointers } from "../src/device/pointers.ts";
import { ok, quiet, testEnv, WAIT_MS } from "./support/client.ts";
import { FAKE_OMO, omoClient, sessionText, standInOmo } from "./support/omo-stand-in.ts";
import { makeReach } from "./support/reach.ts";
import { makeRig, type Rig } from "./support/rig.ts";
import { toolsWith } from "./support/thread-tools.ts";

const device = "00000000000040008000000000000002";
const unknown = {
  kind: "error",
  error: { code: "device_unavailable", details: { reason: "delivery_unknown" } },
};
let rig: Rig;

beforeEach(() => {
  rig = makeRig();
});

afterEach(() => rig.dispose());

const wrapper = (body: string): string => {
  const bin = join(rig.base, "relay");
  writeFileSync(bin, `#!/bin/sh\nset -e\n${body}\nexec "${FAKE_OMO}" "$@"\n`);
  chmodSync(bin, 0o755);
  return bin;
};

test("a named interrupt cannot stop the relay turn that replaced its target", async () => {
  rig.hold();
  const replaced = join(rig.base, "replaced");
  const bin = wrapper(`if [ "$1 $2" = "remote sessions" ] && [ ! -e "${replaced}" ]; then
    for file in "${rig.base}"/fake-relay-*.json; do id=\${file##*/fake-relay-}; id=\${id%.json}; done
    "${FAKE_OMO}" remote interrupt "$id" --json >/dev/null
    "${FAKE_OMO}" remote send "$id" replacement --no-wait --json >/dev/null
    touch "${replaced}"
  fi`);
  const c = omoClient(rig, bin);
  const { thread } = ok(
    await c.device(device).thread_create({ harness: "omo", prompt: "first" }),
  ).thread;
  try {
    expect(await waitForFile(replaced, WAIT_MS)).toBe(true);
    const stopped = await c.thread_interrupt({ thread, turn_id: "t0001" });
    expect(JSON.parse(sessionText())).toMatchObject({ running: 1, held: true, interrupted: false });
    expect(stopped).toMatchObject({ kind: "ok", interrupted: false });
  } finally {
    rig.release();
    await quiet(c, thread);
  }
});

test("a stop that reached the relay but lost its receipt is unknown", async () => {
  rig.hold();
  const c = omoClient(rig, standInOmo(rig, "remote interrupt", true, { code: 255 }));
  const { thread } = ok(
    await c.device(device).thread_create({ harness: "omo", prompt: "first" }),
  ).thread;
  try {
    expect(await waitForFile(rig.held, WAIT_MS)).toBe(true);
    const stopped = await c.thread_interrupt({ thread });
    expect(JSON.parse(sessionText())).toMatchObject({ held: false, interrupted: true });
    expect(stopped).toMatchObject(unknown);
  } finally {
    rig.release();
    await quiet(c, thread);
  }
});

test("a turn the thread does not have is refused alike by interrupt and retract", async () => {
  const c = connect({ home: rig.base, env: testEnv(rig) });
  const { thread } = ok(await c.thread_create({ harness: "echo", prompt: "first" })).thread;
  await quiet(c, thread);

  const answers = [];
  for (const turn_id of ["nope", "t0009"]) {
    answers.push(await c.thread_interrupt({ thread, turn_id }));
    answers.push(await c.thread_retract({ thread, turn_id }));
  }

  expect(answers).toEqual(
    Array.from({ length: 4 }, () =>
      expect.objectContaining({
        kind: "error",
        error: expect.objectContaining({
          code: "not_found",
          details: expect.objectContaining({ reason: "no_turn" }),
        }),
      }),
    ),
  );
});

test("naming a queued turn leaves it queued and the running turn alone", async () => {
  rig.hold();
  const c = connect({ home: rig.base, env: testEnv(rig) });
  const { thread } = ok(await c.thread_create({ harness: "echo", prompt: "first" })).thread;
  try {
    expect(await waitForFile(rig.held, WAIT_MS)).toBe(true);
    const queued = ok(await c.thread_send({ thread, message: "second", delivery: "follow_up" }));
    if (!("turn_id" in queued)) throw new Error("no queued turn");
    const stopped = await c.thread_interrupt({ thread, turn_id: queued.turn_id });
    expect(ok(await c.thread_list({})).threads).toMatchObject([{ status: "running", queued: 1 }]);
    expect(stopped).toMatchObject({ kind: "ok", interrupted: false });
  } finally {
    rig.release();
    await quiet(c, thread);
  }
  expect(rig.fake().filter((f) => f.kind === "stdin" && f.text.includes("second"))).toHaveLength(1);
});

test("a missing launcher after publication cannot be a safe refusal", async () => {
  const c = connect({
    home: rig.base,
    env: { ...testEnv(rig), PATH: rig.base, OMO_HARNESS_VIA: "hc" },
  });
  const { thread } = ok(await c.thread_create({ harness: "echo" })).thread;
  const sent = await c.thread_send({ thread, message: "once" });
  expect(ok(await c.thread_list({})).threads).toMatchObject([{ queued: 1 }]);
  expect(sent).toMatchObject(unknown);
});

test("a model selected on the receiver without a reply is unknown", async () => {
  const selected = join(rig.base, "selected");
  const c = omoClient(
    rig,
    wrapper(`if [ "$1 $2" = "remote model" ]; then echo "$4" >> "${selected}"; exit 255; fi`),
  );
  const { thread } = ok(
    await c.device(device).thread_create({ harness: "omo", prompt: "first" }),
  ).thread;
  await quiet(c, thread);
  const changed = await c.thread_set_model({ thread, model: "test/second" });
  expect(readFileSync(selected, "utf8")).toBe("test/second\n");
  expect(changed).toMatchObject(unknown);
});

test("a close without the closed field leaves the pointer usable", async () => {
  const tools = {
    ...toolsWith([]),
    thread_close: async () => ({ details: { result: { kind: "ok" } } }),
  };
  const c = connect({ env: testEnv(rig), home: rig.base, tools });
  ok(await c.thread_create({ harness: "omo", name: "kept" }));
  const closed = await c.thread_close({ thread: "kept" });
  expect(await loadPointers(c.settings.stateDir)).toMatchObject([{ name: "kept" }]);
  expect(closed).toMatchObject(unknown);
  expect((await c.thread_read({ thread: "kept" })).kind).toBe("ok");
});

test("a keyed create with a different name changes neither the pointer nor the receiver", async () => {
  const reach = makeReach(rig, "hc");
  const c = reach.client();
  const d = c.device("far-box");
  const input = { harness: "echo", name: "first", idempotency_key: "shared" };
  const { thread } = ok(await d.thread_create(input)).thread;
  const before = await loadPointers(c.settings.stateDir);
  const again = await d.thread_create({ ...input, name: "second" });
  expect(again.kind === "error" ? again.error.code : again.thread.thread).toBe(
    "idempotency_conflict",
  );
  expect(await loadPointers(c.settings.stateDir)).toEqual(before);
  expect(ok(await reach.there.thread_list({})).threads).toMatchObject([{ thread, name: "first" }]);
});

test("a definite rename conflict keeps its code, remedy and pointer name", async () => {
  const refusal = { code: "name_conflict", message: "taken", next_action: "Choose another name." };
  const tools = {
    ...toolsWith([]),
    thread_rename: async () => ({ details: { result: { kind: "error", error: refusal } } }),
  };
  const c = connect({ env: testEnv(rig), home: rig.base, tools });
  ok(await c.thread_create({ harness: "omo", name: "old" }));
  const renamed = await c.thread_rename({ thread: "old", name: "taken" });
  expect(await loadPointers(c.settings.stateDir)).toMatchObject([{ name: "old" }]);
  expect(renamed).toMatchObject({ kind: "error", error: refusal });
});

test("a confirmed device create returns its generated replay key", async () => {
  const reach = makeReach(rig, "hc");
  const c = reach.client();
  const d = c.device("far-box");
  const input = { harness: "echo", name: "first" };
  const created = ok(await d.thread_create(input));
  const [pointer] = await loadPointers(c.settings.stateDir);
  if (!pointer?.idempotency_key) throw new Error("pointer has no replay key");
  expect("idempotency_key" in created && created.idempotency_key).toBe(pointer.idempotency_key);
  expect(created).toMatchObject({ pointer: pointer.id });
  const again = ok(await d.thread_create({ ...input, idempotency_key: pointer.idempotency_key }));
  expect(again.thread.thread).toBe(created.thread.thread);
  expect(ok(await reach.there.thread_list({})).threads).toHaveLength(1);
});
