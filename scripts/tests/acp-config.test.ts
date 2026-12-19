import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { connect, type Harness } from "../sdk.ts";
import { parseFacts } from "../src/conformance/protocol.ts";
import { isRecord } from "../src/core/files.ts";
import { ok, quietAll, refusal, testEnv, WAIT_MS } from "./support/client.ts";
import { makeRig, type Rig } from "./support/rig.ts";

// A14 on v1: the agent's config options as its session reports them, read and set through
// thread_config_get and thread_config_set; a value set is applied from the next turn, through a
// new child that resumes the session, and a value the option does not take is refused.

const FAKE_ACP = join(import.meta.dir, "support", "fake-acp.ts");
const OPTIONS = [
  {
    id: "effort",
    name: "Effort",
    type: "select",
    currentValue: "low",
    options: [
      { value: "low", name: "Low" },
      { value: "high", name: "High" },
    ],
  },
  { id: "web", name: "Web search", type: "boolean", currentValue: false },
];

let rig: Rig;
let client: Harness;
const start = (fake: object, acp?: object) => {
  const drivers = join(rig.base, "drivers");
  mkdirSync(drivers, { recursive: true });
  const spec = {
    ...(acp === undefined ? {} : { acp }),
    fap: 1,
    id: "configured",
    label: "An ACP stand-in with options",
    wire: "acp",
    command: [FAKE_ACP],
  };
  writeFileSync(join(drivers, "configured.json"), JSON.stringify(spec));
  rig.set("FAKE_ACP", JSON.stringify(fake));
  rig.set("HARNESS_KIT_RECORD", join(rig.base, "facts.ndjson"));
  client = connect({ env: { ...testEnv(rig), OMO_HARNESS_DRIVERS: drivers }, home: rig.base });
};
beforeEach(() => {
  rig = makeRig();
});
afterEach(async () => {
  await quietAll(client);
  rig.dispose();
});

const setOptions = async () =>
  parseFacts(await Bun.file(join(rig.base, "facts.ndjson")).text()).flatMap((fact) => {
    if (fact.kind !== "stdin") return [];
    const frame: unknown = JSON.parse(fact.text);
    return typeof frame === "object" &&
      frame !== null &&
      "method" in frame &&
      frame.method === "session/set_config_option" &&
      "params" in frame
      ? [frame.params]
      : [];
  });

const valueOf = (options: readonly unknown[], id: string): unknown => {
  const option = options.find((each) => isRecord(each) && each["id"] === id);
  return isRecord(option) ? option["current_value"] : undefined;
};

test("a thread's agent options are read, set and applied from the next turn", async () => {
  start({ config_options: OPTIONS });
  const thread = ok(await client.thread_create({ harness: "configured", prompt: "one" })).thread
    .thread;
  ok(await client.thread_read({ thread, wait_ms: WAIT_MS }));
  const read = ok(await client.thread_config_get({ thread }));
  const set = ok(await client.thread_config_set({ thread, config_id: "effort", value: "high" }));
  const wrong = await client.thread_config_set({ thread, config_id: "effort", value: "max" });
  const missing = await client.thread_config_set({ thread, config_id: "nope", value: true });
  ok(await client.thread_send({ thread, message: "two" }));
  ok(await client.thread_read({ thread, wait_ms: WAIT_MS }));
  expect({
    read: [valueOf(read.options, "effort"), valueOf(read.options, "web")],
    set: { held: set.held, effort: valueOf(set.options, "effort") },
    wrong: refusal(wrong).code,
    missing: refusal(missing).code,
    applied: await setOptions(),
  }).toMatchObject({
    read: ["low", false],
    // What the agent holds until the next turn applies the held value.
    set: { held: { effort: "high" }, effort: "low" },
    wrong: "invalid_arguments",
    missing: "invalid_arguments",
    applied: [{ configId: "effort", value: "high" }],
  });
});

test("a thread whose agent reported no options is refused", async () => {
  start({});
  const thread = ok(await client.thread_create({ harness: "configured", prompt: "one" })).thread
    .thread;
  ok(await client.thread_read({ thread, wait_ms: WAIT_MS }));
  expect(refusal(await client.thread_config_get({ thread }))).toEqual({
    code: "unsupported",
    reason: "config_unknown",
  });
});

test("config values given at create apply when the first session opens", async () => {
  start({ config_options: OPTIONS });
  const made = ok(
    await client.thread_create({ harness: "configured", prompt: "one", config: { web: true } }),
  );
  ok(await client.thread_read({ thread: made.thread.thread, wait_ms: WAIT_MS }));
  expect(await setOptions()).toMatchObject([{ configId: "web", value: true }]);
});

test("a reasoning level the agent has no thought_level option for ends the turn, naming the level", async () => {
  start({ config_options: OPTIONS }, { reasoning: ["high"] });
  const made = ok(
    await client.thread_create({ harness: "configured", prompt: "one", reasoning: "high" }),
  );
  const read = ok(await client.thread_read({ thread: made.thread.thread, wait_ms: WAIT_MS }));
  expect({
    status: read.turn?.status,
    kind: read.turn?.error_kind,
    named: read.turn?.error?.includes("high") === true,
  }).toEqual({ status: "error", kind: "reasoning_unsupported", named: true });
});

test("a value the agent refuses is a notice, the turn runs, and the thread can still be configured", async () => {
  start({ config_options: OPTIONS, refuse_config: ["web"] });
  const made = ok(
    await client.thread_create({ harness: "configured", prompt: "one", config: { web: true } }),
  );
  const thread = made.thread.thread;
  const first = ok(await client.thread_read({ thread, wait_ms: WAIT_MS }));
  ok(await client.thread_send({ thread, message: "two" }));
  const second = ok(await client.thread_read({ thread, wait_ms: WAIT_MS }));
  const notices: string[] = [];
  for await (const event of client.events({
    thread,
    replay: true,
    until_idle: true,
    vocabulary: 2,
  }))
    if (event.kind === "notice") notices.push(JSON.stringify(event));
  const read = await client.thread_config_get({ thread });
  expect({
    first: first.turn?.status,
    second: second.turn?.status,
    notices: notices.filter((title) => title.includes("web")).length,
    readable: read.kind,
  }).toEqual({ first: "success", second: "success", notices: 2, readable: "ok" });
});

test("a value the agent took stays held, so every new agent process is handed it", async () => {
  start({ config_options: OPTIONS });
  const thread = ok(await client.thread_create({ harness: "configured", prompt: "one" })).thread
    .thread;
  ok(await client.thread_read({ thread, wait_ms: WAIT_MS }));
  ok(await client.thread_config_set({ thread, config_id: "effort", value: "high" }));
  ok(await client.thread_send({ thread, message: "two" }));
  ok(await client.thread_read({ thread, wait_ms: WAIT_MS }));
  const took = ok(await client.thread_config_get({ thread }));
  // Setting the value the agent already holds keeps it on the thread: it is not dropped.
  const again = ok(await client.thread_config_set({ thread, config_id: "effort", value: "high" }));
  // The next agent process, started for this turn, is handed the value the thread still holds.
  const before = (await setOptions()).length;
  ok(await client.thread_send({ thread, message: "three" }));
  ok(await client.thread_read({ thread, wait_ms: WAIT_MS }));
  const handed = (await setOptions()).slice(before);
  const back = ok(await client.thread_config_set({ thread, config_id: "effort", value: "low" }));
  expect({
    took: [valueOf(took.options, "effort"), took.held],
    again: again.held,
    handed,
    back: back.held,
  }).toEqual({
    took: ["high", { effort: "high" }],
    again: { effort: "high" },
    handed: [{ sessionId: expect.any(String), configId: "effort", value: "high" }],
    back: { effort: "low" },
  });
});
