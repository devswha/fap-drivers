import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { connect, type Harness } from "../sdk.ts";
import { probeAction } from "../src/core/drivers/probe-actions.ts";
import { ok, quietAll, testEnv } from "./support/client.ts";
import { makeRig, type Rig } from "./support/rig.ts";

// A failed probe's row carries the agent's own words in probe_error, colour codes removed, and an
// instruction in next_action: the default one, or the OpenCode database one (code-yeongyu/fap-drivers#8).

const OPENCODE = "Error: Database is not empty and has no session table";

let rig: Rig;
let client: Harness;
let drivers: string;
const attach = (id: string, said: string): void => {
  writeFileSync(
    join(rig.base, `${id}.ts`),
    `console.error(${JSON.stringify(said)});\nprocess.exit(1);\n`,
  );
  writeFileSync(
    join(drivers, `${id}.json`),
    JSON.stringify({
      fap: 1,
      id,
      label: id,
      wire: "acp",
      command: ["bun", join(rig.base, `${id}.ts`)],
      acp: { versions: [1] },
    }),
  );
};
beforeEach(() => {
  rig = makeRig();
  drivers = join(rig.base, "drivers");
  mkdirSync(drivers, { recursive: true });
  client = connect({ env: { ...testEnv(rig), FAP_DRIVERS_PATH: drivers }, home: rig.base });
});
afterEach(async () => {
  await quietAll(client);
  rig.dispose();
});

const rowOf = async (id: string) => {
  const listed = ok(await client.harnesses({ refresh: true }));
  return listed.harnesses.find((row) => row.id === id)?.surfaces?.[0];
};

test("a coloured error reaches probe_error without its codes, and next_action says what to do", async () => {
  attach("coloured", "\u001b[91m\u001b[1mError: \u001b[0mthe agent cannot start");

  const row = await rowOf("coloured");

  expect(row).toMatchObject({ available: false, reason: "probe_failed" });
  expect(row?.probe_error).toContain("Error: the agent cannot start");
  expect(row?.probe_error).not.toContain("\u001b");
  expect(row?.next_action).toBe(probeAction(row?.probe_error ?? ""));
  expect(row?.next_action).toContain("harnesses({ refresh: true })");
  expect(row?.next_action).not.toContain("cannot start");
});

test("OpenCode's database error is told to use a fresh data folder", async () => {
  attach("opencode-like", `\u001b[91m\u001b[1m${OPENCODE}\u001b[0m`);

  const row = await rowOf("opencode-like");

  expect(row?.probe_error).toContain(OPENCODE);
  expect(row?.next_action).toContain("XDG_DATA_HOME");
  expect(row?.next_action).toContain("OPENCODE_DB=opencode.db");
});

test("a failed probe is not kept: the next listing asks the agent again", async () => {
  attach("flaky", "first failure");
  await rowOf("flaky");
  attach("flaky", "second failure");

  expect((await rowOf("flaky"))?.probe_error).toContain("second failure");
});
