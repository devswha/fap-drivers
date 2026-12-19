import { afterEach, expect, test } from "bun:test";
import { connect } from "../../sdk.ts";
import { resolveSettings } from "../core/env-secrets/env.ts";
import type { Result } from "../core/primitives/result.ts";
import { ok, quietAll, testEnv } from "../../tests/support/client.ts";
import { makeReach } from "../../tests/support/reach.ts";
import { makeRig } from "../../tests/support/rig.ts";
import { envGate, forgetEnvChecks, KEEP_MS, STATE_REUSE_MS } from "./env-gate.ts";

afterEach(forgetEnvChecks);

const refused = (
  code: "unsupported" | "device_unavailable" | "scope_denied",
  reason: string,
): Result<object> => ({
  kind: "error",
  error: { code, message: reason, details: { reason } },
});

// The machine's state token as a test sets it: the same until the test changes it.
let farState = "state-1";
const state = async (): Promise<Result<object>> => {
  const answer: Result<{ readonly state: string }> = { kind: "ok", state: farState };
  return answer;
};
afterEach(() => {
  farState = "state-1";
});

const counting = (answers: Result<object>[]) => {
  let asked = 0;
  const check = async () => {
    asked += 1;
    return answers.shift() ?? { kind: "ok" as const };
  };
  return { check, asked: () => asked };
};

const settingsWith = (token: string, names: readonly string[] = ["TOKEN"]) =>
  resolveSettings({ env: { TOKEN: token, PATH: process.env["PATH"] ?? "" }, check_env: names });

test("without check_env nothing is checked", async () => {
  const { check, asked } = counting([]);
  expect(await envGate(resolveSettings({ env: {} }), "box", state, check)()).toBeUndefined();
  expect(
    await envGate(resolveSettings({ env: {}, check_env: [] }), "box", state, check)(),
  ).toBeUndefined();
  expect(asked()).toBe(0);
});

test("clients with the same values share one check per machine; other values are checked apart (QA-HARNESS-20)", async () => {
  const { check, asked } = counting([]);
  for (let client = 0; client < 7; client += 1)
    expect(await envGate(settingsWith("value-0001"), "box", state, check)()).toBeUndefined();
  await envGate(settingsWith("value-0001"), "other", state, check)();
  await envGate(settingsWith("value-0002"), "box", state, check)();
  expect(asked()).toBe(3);
});

test("a kept pass is checked again when the machine's state token changes (restart, re-config, value) (QA-HARNESS-21)", async () => {
  let now = 0;
  const { check, asked } = counting([]);
  const gate = envGate(settingsWith("value-0001"), "box", state, check, () => now);
  await gate();
  await gate();
  farState = "state-2";
  await gate();
  expect(asked()).toBe(1);
  now = STATE_REUSE_MS;
  await gate();
  await gate();
  expect(asked()).toBe(2);
});

test("a state refusal answers the call and keeps nothing", async () => {
  const { check, asked } = counting([]);
  const refusing = async (): Promise<Result<object>> => refused("scope_denied", "env_not_listed");
  expect(await envGate(settingsWith("value-0001"), "box", refusing, check)()).toMatchObject({
    error: { details: { reason: "env_not_listed" } },
  });
  expect(asked()).toBe(0);
});

test("a kept answer expires after KEEP_MS on the injected clock", async () => {
  let now = 0;
  const { check, asked } = counting([]);
  const gate = () => envGate(settingsWith("value-0001"), "box", state, check, () => now)();
  await gate();
  now = KEEP_MS - 1;
  await gate();
  now = KEEP_MS;
  await gate();
  expect(asked()).toBe(2);
});

test("a mismatch is kept; an unreachable machine and rate_limited are asked again", async () => {
  const mismatch = counting([refused("unsupported", "env_mismatch")]);
  for (let call = 0; call < 2; call += 1)
    expect(await envGate(settingsWith("value-0001"), "box", state, mismatch.check)()).toMatchObject(
      {
        error: { details: { reason: "env_mismatch" } },
      },
    );
  expect(mismatch.asked()).toBe(1);

  for (const [code, reason] of [
    ["device_unavailable", "x"],
    ["scope_denied", "rate_limited"],
  ] as const) {
    const retried = counting([refused(code, reason)]);
    const gate = envGate(settingsWith("value-0001"), `far-${reason}`, state, retried.check);
    expect(await gate()).toMatchObject({ error: { code } });
    expect(await gate()).toBeUndefined();
    expect(retried.asked()).toBe(2);
  }
});

test("every route to a far machine is gated: its client and a <machine>/<thread> address from this one (QA-HARNESS-19)", async () => {
  const rig = makeRig();
  const reach = makeReach(rig, "ssh");
  const checked = connect({ env: reach.env, home: rig.base, check_env: ["HARNESS_KIT_CHECKED"] });
  const plain = reach.client();
  const notListed = {
    kind: "error",
    error: { code: "scope_denied", details: { reason: "env_not_listed" } },
  };
  try {
    const far = "far-box/0f4c9a52-8d3b-4e7a-9c1d-2b6e8f0a1c3d";
    expect(await checked.device("far-box").thread_list({})).toMatchObject(notListed);
    expect(await checked.thread_read({ thread: far })).toMatchObject(notListed);
    expect(await checked.thread_send({ thread: far, message: "never sent" })).toMatchObject(
      notListed,
    );
    expect(await checked.thread_rename({ thread: far, name: "never" })).toMatchObject(notListed);
    ok(await plain.device("far-box").thread_list({}));
    ok(await checked.thread_list({}));
    ok(await connect({ env: testEnv(rig), home: rig.base, check_env: ["X"] }).here.thread_list({}));
  } finally {
    await quietAll(checked);
    await quietAll(plain);
    rig.dispose();
  }
});

test("a busy client asks the machine's state once per STATE_REUSE_MS, not once per call (QA-HARNESS-22)", async () => {
  let now = 0;
  let stateAsks = 0;
  const counted = async (): Promise<Result<object>> => {
    stateAsks += 1;
    return state();
  };
  const { check } = counting([]);
  const gate = envGate(settingsWith("value-0001"), "box", counted, check, () => now);
  for (let call = 0; call < 130; call += 1) expect(await gate()).toBeUndefined();
  expect(stateAsks).toBe(1);
  now = STATE_REUSE_MS;
  await gate();
  expect(stateAsks).toBe(2);
});

test("a machine whose skill predates env_state is refused env_check_unsupported, with its install hint (QA-HARNESS-23)", async () => {
  const { check, asked } = counting([]);
  const old = async (): Promise<Result<object>> => ({
    kind: "error",
    error: {
      code: "unsupported",
      message: "The skill on box (80587b5) does not answer env_state.",
      next_action: 'Update the skill there with device("box").install(), then call again.',
      details: { op: "env_state", host_revision: "80587b5" },
    },
  });
  expect(await envGate(settingsWith("value-0001"), "box", old, check)()).toMatchObject({
    error: {
      code: "unsupported",
      next_action: 'Update the skill there with device("box").install(), then call again.',
      details: { reason: "env_check_unsupported", op: "env_state" },
    },
  });
  expect(asked()).toBe(0);
});
