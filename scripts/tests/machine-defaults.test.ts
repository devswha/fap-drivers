import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { machineDefaults } from "../src/core/create/machine-defaults.ts";
import { makeRig, type Rig } from "./support/rig.ts";

let rig: Rig;
let config: string;
beforeEach(() => {
  rig = makeRig();
  const dir = join(rig.base, ".config", "fap-drivers");
  mkdirSync(dir, { recursive: true });
  config = join(dir, "defaults.json");
});
afterEach(() => rig.dispose());

test("only an explicit allowlist opts a normally skipped harness in, and exclusions win", async () => {
  const read = () =>
    Promise.all(["omo", "omo-compatible", "codex"].map((id) => machineDefaults(rig.base, id)));
  const defaults = { skills: ["omo-skills"] };
  writeFileSync(config, JSON.stringify(defaults));
  expect(await read()).toEqual([{}, {}, defaults]);
  writeFileSync(
    config,
    JSON.stringify({
      ...defaults,
      harnesses: ["omo", "omo-compatible"],
      exclude_harnesses: ["omo"],
    }),
  );
  expect(await read()).toEqual([{}, defaults, {}]);
});

test.each(
  [
    null,
    [],
    { skill: ["demo"] },
    { skills: "demo" },
    { harnesses: [""] },
    { exclude_harnesses: [2] },
    { preamble: false },
  ].map((value) => JSON.stringify(value)),
)("invalid defaults %s are a typed refusal", async (value) => {
  writeFileSync(config, value);
  expect(await machineDefaults(rig.base, "codex").catch((error: unknown) => error)).toMatchObject({
    body: { code: "invalid_arguments" },
  });
});
