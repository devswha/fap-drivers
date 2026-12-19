import { afterEach, expect, test } from "bun:test";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { connect, type Harness } from "../../sdk.ts";
import { ok, quietAll } from "../../tests/support/client.ts";
import { useKit } from "../../tests/support/link-kit/kit.ts";
import { CHOOSING } from "../../tests/support/reach.ts";
import { forgetEnvChecks, forgetEnvStates } from "./env-gate.ts";
import { ALLOW_VAR } from "./env.ts";

// A far machine served over the pipe route in this process reads its environment on every call,
// so a test changes the far's value, allow-list and key while the caller's stay as connected;
// forgetEnvStates stands for the STATE_REUSE_MS a caller waits before it asks the far's token again.

const kit = useKit();
const clients: Harness[] = [];
afterEach(async () => {
  forgetEnvChecks();
  await Promise.all(clients.splice(0).map((client) => quietAll(client)));
});

const NAME = "HARNESS_KIT_CHECKED";

const checkedClient = (pipes: Harness["settings"]["pipes"]) => {
  const { reach, rig } = kit();
  const client = connect({
    env: { ...reach.env, ...CHOOSING, [NAME]: "value-0001" },
    home: rig.base,
    ...(pipes === undefined ? {} : { pipes }),
    check_env: [NAME],
  });
  clients.push(client);
  return client.device("piped");
};

const challenges = () => {
  const path = join(kit().farState, "lane", "env-check", "issued.jsonl");
  return existsSync(path)
    ? readFileSync(path, "utf8")
        .split("\n")
        .filter((line) => line !== "").length
    : 0;
};

test("over the pipe route a kept pass is reused until the far's value, allow-list or key changes (QA-HARNESS-21)", async () => {
  const { rig, farState } = kit();
  const { pipes } = kit().passing().client.settings;
  rig.set(ALLOW_VAR, NAME);
  rig.set(NAME, "value-0001");

  ok(await checkedClient(pipes).thread_list({}));
  ok(await checkedClient(pipes).thread_list({}));
  expect(challenges()).toBe(1);

  rig.set(NAME, "value-0002");
  forgetEnvStates();
  expect(await checkedClient(pipes).thread_list({})).toMatchObject({
    kind: "error",
    error: { details: { reason: "env_mismatch" } },
  });
  expect(challenges()).toBe(2);

  rig.set(NAME, "value-0001");
  rig.set(ALLOW_VAR, `${NAME},HARNESS_KIT_OTHER`);
  forgetEnvStates();
  ok(await checkedClient(pipes).thread_list({}));
  expect(challenges()).toBe(3);

  rmSync(join(farState, "lane", "env-check", "state.key"));
  forgetEnvStates();
  ok(await checkedClient(pipes).thread_list({}));
  expect(challenges()).toBe(4);
  ok(await checkedClient(pipes).thread_list({}));
  expect(challenges()).toBe(4);
});
