import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { connect } from "../sdk.ts";
import { testEnv } from "./support/client.ts";
import { makeRig, type Rig } from "./support/rig.ts";
import { everyFile, NAME, recoverable } from "./support/two-turns.ts";

// A surface's usable check is a probe of this machine, never of what a caller handed over: the
// codex app server probe keeps its answer per binary for every client, so a probe child that saw a
// handed value and said it on stderr would hand it to the next client and keep it on disk.

let rig: Rig;

beforeEach(() => {
  rig = makeRig();
});

afterEach(() => {
  rig.release();
  rig.dispose();
});

const VALUE = "synthetic-probe-value-4c7";

test("a handed create then a plain one: neither error nor any file under state holds the value a probe child said", async () => {
  const codex = join(rig.base, "codex-says");
  writeFileSync(codex, `#!/bin/sh\nread -r _\necho "no app server here: $${NAME}" >&2\nexit 1\n`);
  chmodSync(codex, 0o755);
  const bins = { codex };
  const handed = connect({ env: { ...testEnv(rig), [NAME]: VALUE }, home: rig.base, bins });
  const plain = connect({ env: testEnv(rig), home: rig.base, bins });
  const params = { harness: "codex", surface: "app-server-own" };

  const first = await handed.thread_create(params);
  const second = await plain.thread_create(params);

  for (const refused of [first, second]) {
    expect(refused).toMatchObject({ kind: "error" });
    expect(JSON.stringify(refused)).toContain("no app server here");
    expect(recoverable(JSON.stringify(refused), VALUE)).toBe(false);
  }
  const state = join(rig.base, "state");
  expect(readdirSync(join(state, "probes", "codex-app-server"))).not.toEqual([]);
  expect(recoverable(everyFile(state), VALUE)).toBe(false);
});
