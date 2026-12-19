import { afterEach, beforeEach, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Harness } from "../sdk.ts";
import { clientFor, ok, quietAll } from "./support/client.ts";
import { makeRig, type Rig } from "./support/rig.ts";

let rig: Rig;
let client: Harness;

beforeEach(() => {
  rig = makeRig();
  client = clientFor(rig);
});

afterEach(async () => {
  await quietAll(client);
  rig.dispose();
});

const echoListing = (id: string, presets: readonly string[]): void => {
  const echo = JSON.stringify(join(import.meta.dir, "support", "echo-driver.ts"));
  writeFileSync(
    join(rig.base, "drivers", `${id}.ts`),
    [
      `import { driver as echo } from ${echo};`,
      "export const driver = (kit) => {",
      "  const base = echo(kit);",
      `  const capabilities = { ...base.capabilities, presets: ${JSON.stringify(presets)} };`,
      `  return { ...base, id: ${JSON.stringify(id)}, capabilities };`,
      "};",
    ].join("\n"),
  );
};

test("a create without a preset takes full-access when listed, else the first listed preset", async () => {
  echoListing("guarded", ["read-only", "auto"]);

  const presets = [];
  for (const harness of ["echo", "guarded"]) {
    const { thread } = ok(await client.thread_create({ harness })).thread;
    presets.push(ok(await client.thread_read({ thread })).thread.permission_preset);
  }

  expect(presets).toEqual(["full-access", "read-only"]);
});
