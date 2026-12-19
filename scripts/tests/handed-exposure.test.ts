import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { kit } from "../src/driver-kit/kit.ts";
import { driver } from "../src/drivers/agy-acp.ts";
import { acpEngine, ioWith, SESSION, THREAD, turn } from "./support/acp-engine.ts";
import { ok, quietAll, WAIT_MS } from "./support/client.ts";
import { makeReach, type Reach } from "./support/reach.ts";
import { makeRig, type Rig } from "./support/rig.ts";
import { scriptedChild } from "./support/scripted-rpc.ts";

// A handed value reaches the agent's child and nothing else: not a helper the library runs, not
// a log a runtime warning lands in. A certificate path this process cannot read is refused.

let rig: Rig;
let reach: Reach | undefined;

beforeEach(() => {
  rig = makeRig();
});

afterEach(async () => {
  rig.release();
  if (reach !== undefined) await quietAll(reach.there);
  reach = undefined;
  rig.dispose();
});

const NAME = "HARNESS_TEST_COLOR";
const VALUE = "synthetic-handed-value-7f3a";
const refusedFor = (reason: string, names: readonly string[]) => ({
  kind: "error",
  error: { code: "unsupported", details: { reason, names } },
});

test("the process list an agy turn reads before and after it runs gets none of the agent's values", async () => {
  const bin = join(rig.base, "listing-ps");
  const seen = join(rig.base, "ps-env");
  mkdirSync(bin);
  writeFileSync(join(bin, "ps"), `#!/bin/sh\n/usr/bin/env >> '${seen}'\nprintf '1 sh\\n'\n`);
  chmodSync(join(bin, "ps"), 0o755);
  const child = scriptedChild(acpEngine({ turn: () => ({ stopReason: "end_turn" }) }));

  const outcome = await driver(kit)
    .open({ ...THREAD, session: { id: SESSION }, env: { PATH: bin, [NAME]: VALUE } })
    .run(turn("go"), ioWith(child, []));

  expect(outcome.status).toBe("success");
  expect(existsSync(seen)).toBe(true);
  expect(readFileSync(seen, "utf8")).not.toContain(VALUE);
});

test("a runtime warning quoting a handed value is logged without it", async () => {
  const through = makeReach(rig, "hc");
  reach = through;
  const client = through.client({ [NAME]: VALUE });

  const made = ok(
    await client.device("far-box").thread_create({ harness: "echo", prompt: `warn-env ${NAME}` }),
  );
  ok(await through.there.thread_read({ thread: made.thread.thread, wait_ms: WAIT_MS }));

  const turns = join(
    through.far,
    ".local",
    "state",
    "omo-harness",
    "threads",
    made.thread.thread,
    "turns",
  );
  const logs = readdirSync(turns)
    .map((slot) => join(turns, slot, "stderr.log"))
    .filter(existsSync);
  const logged = logs.map((path) => readFileSync(path, "utf8")).join("");
  expect(logged).toContain("Ignoring extra certs");
  expect(logged).not.toContain(VALUE);
});

for (const [name, make] of [
  [
    "SSL_CERT_FILE",
    (path: string) => {
      writeFileSync(path, "synthetic certificate");
      chmodSync(path, 0o000);
    },
  ],
  [
    "SSL_CERT_DIR",
    (path: string) => {
      mkdirSync(path);
      writeFileSync(join(path, "ca.pem"), "synthetic certificate");
      chmodSync(path, 0o400);
    },
  ],
] as const) {
  test(`a ${name} this process may not read is refused by name, here and on a device`, async () => {
    const through = makeReach(rig, "hc");
    reach = through;
    const path = join(rig.base, "unreadable");
    make(path);
    try {
      const client = through.client({ [name]: path });

      const here = await client.thread_create({ harness: "echo", prompt: "x" });
      const far = await client.device("far-box").thread_create({ harness: "echo", prompt: "x" });

      expect(here).toMatchObject(refusedFor("env_scrubbed", [name]));
      expect(far).toMatchObject(refusedFor("env_scrubbed", [name]));
    } finally {
      chmodSync(path, 0o700);
    }
  });
}
