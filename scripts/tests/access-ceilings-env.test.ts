import { afterEach, beforeEach, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { connect, type Harness } from "../sdk.ts";
import { setCeilings } from "./support/ceilings.ts";
import { clientFor, ok, quietAll, refusal, testEnv } from "./support/client.ts";
import { makeRig, type Rig } from "./support/rig.ts";

// What a client made with connect({ env }) cannot do to a host's ceilings (core/env-secrets/access.ts): move
// the ceilings file, or hand the agent a name that steers it around the preset.

let rig: Rig;
let plain: Harness;
const opened: Harness[] = [];

// Long enough to be handed (handed.ts MIN_HANDED), and unlike anything in this process.
const VALUE = "handed-value-0123456789-abcdefghij";

const handing = (names: readonly string[]): Harness => {
  const client = connect({
    env: { ...testEnv(rig), ...Object.fromEntries(names.map((name) => [name, VALUE])) },
    home: rig.base,
  });
  opened.push(client);
  return client;
};

const detailsOf = (result: {
  readonly kind: string;
  readonly error?: { readonly details?: object };
}) => result.error?.details;

beforeEach(() => {
  rig = makeRig();
  plain = clientFor(rig);
});

afterEach(async () => {
  for (const client of [plain, ...opened.splice(0)]) await quietAll(client);
  rig.dispose();
});

test("connect({ env }) naming another ceilings file does not move the host's ceilings", async () => {
  setCeilings(rig.base, JSON.stringify({ access: "read" }));
  const open = join(rig.base, "open.json");
  writeFileSync(open, JSON.stringify({ access: "full" }));
  const client = connect({
    env: { ...testEnv(rig), FAP_DRIVERS_ACCESS_CONFIG: open },
    home: rig.base,
  });
  opened.push(client);
  expect(ok(await client.call("hello", {}))["access"]).toBe("read");
  expect(refusal(await client.thread_create({ harness: "echo" }))).toEqual({
    code: "scope_denied",
    reason: "access_ceiling",
  });
});

test("below full-access, a create handing names that steer the agent is refused by name", async () => {
  setCeilings(rig.base, JSON.stringify({ preset_ceiling: "auto" }));
  const created = await handing([
    "CODEX_HOME",
    "FAP_PRESET",
    "ANTHROPIC_DEFAULT_OPUS_MODEL",
  ]).thread_create({
    harness: "echo",
  });
  expect(refusal(created)).toEqual({ code: "scope_denied", reason: "preset_ceiling" });
  expect(detailsOf(created)).toMatchObject({
    field: "env",
    names: ["ANTHROPIC_DEFAULT_OPUS_MODEL", "CODEX_HOME", "FAP_PRESET"],
  });
  expect(ok(await plain.thread_list({})).threads).toEqual([]);
});

test("below full-access, a send handing a steering name gets no turn", async () => {
  setCeilings(rig.base, JSON.stringify({ preset_ceiling: "auto" }));
  const made = ok(await plain.thread_create({ harness: "echo", name: "kept" }));
  const sent = await handing(["CLAUDE_CONFIG_DIR"]).thread_send({
    thread: made.thread.thread,
    message: "hi",
  });
  expect(refusal(sent)).toEqual({ code: "scope_denied", reason: "preset_ceiling" });
  expect(detailsOf(sent)).toMatchObject({ field: "env", names: ["CLAUDE_CONFIG_DIR"] });
});

test("below full-access, a credential handed under its own name still reaches the thread", async () => {
  setCeilings(rig.base, JSON.stringify({ preset_ceiling: "auto" }));
  const made = ok(await handing(["MY_SERVICE_TOKEN"]).thread_create({ harness: "echo" }));
  expect(made.thread.permission_preset).toBe("auto");
});

test("at full-access a steering name is handed as before: there is nothing to widen", async () => {
  ok(await handing(["CODEX_HOME"]).thread_create({ harness: "echo" }));
});
