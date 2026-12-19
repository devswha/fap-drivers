import { expect } from "bun:test";
import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { connect, type Harness } from "../../sdk.ts";
import { isRecord } from "../../src/core/disk/files.ts";
import { quietAll, testEnv } from "../support/client.ts";
import { makeRig } from "../support/rig.ts";

const scripts = resolve(import.meta.dir, "../..");
const golden = join(import.meta.dir, "golden");

const LOG_WAIT_MS = 15_000;

/**
 * Resolves once the thread's event log holds its `turn_ended` event. A runner writes the
 * turn's result before it appends that event, so a golden that pins a seq or a cursor may only
 * be captured after this. The stream is the product's own reader and watcher, bounded by one
 * timer that is cleared once the event came, never by a sleep or a poll.
 */
export const logComplete = async (client: Harness, thread: string): Promise<void> => {
  const late = Promise.withResolvers<never>();
  const bound = setTimeout(() => {
    late.reject(new Error(`turn_ended never reached the event log of ${thread}`));
  }, LOG_WAIT_MS);
  const ended = (async () => {
    for await (const event of client.events({ thread, all_scope: true, replay: true })) {
      if (event.kind === "turn_ended") return;
    }
  })();
  try {
    await Promise.race([ended, late.promise]);
  } finally {
    clearTimeout(bound);
  }
};

export const baseline = () => {
  const rig = makeRig();
  const source = testEnv(rig);
  const env = Object.fromEntries(
    Object.entries(source).filter(([key]) =>
      [
        "HOME",
        "TMPDIR",
        "NODE_COMPILE_CACHE",
        "BUN_RUNTIME_TRANSPILER_CACHE_PATH",
        "FAP_DRIVERS_STATE",
        "FAP_DRIVERS_WORKSPACE",
        "FAP_DRIVERS_PATH",
        "FAP_DRIVERS_SKILL_ROOTS",
        "FAP_DRIVERS_MEMORY_ROOT",
      ].includes(key),
    ),
  );
  env["FAP_DRIVERS_MACHINE"] = "fixture";
  env["HC_TERMINAL_ID"] = "fixture";
  // fleet_local includes the checkout revision. Give both faces the same revision after a move.
  const bin = join(rig.base, "bin");
  mkdirSync(bin);
  env["PATH"] = bin;
  symlinkSync(process.execPath, join(bin, "bun"));
  symlinkSync("/bin/ps", join(bin, "ps"));
  symlinkSync("/bin/sh", join(bin, "sh"));
  const git = join(bin, "git");
  writeFileSync(git, '#!/bin/sh\nif [ "$3" = rev-parse ]; then echo 123abcd; else exit 1; fi\n');
  chmodSync(git, 0o755);
  const bins = { echo: join(scripts, "tests/support/fake-echo.ts") };
  const client = connect({ env, home: rig.base, bins });
  const normal = (text: string) =>
    text
      .replaceAll(rig.base, "<home>")
      .replaceAll(scripts, "<scripts>")
      .replaceAll(/\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/g, "<id>")
      .replaceAll(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z/g, "<timestamp>");
  const cli = async (args: readonly string[], input: object = {}) => {
    const child = Bun.spawn([process.execPath, "cli.ts", ...args], {
      cwd: scripts,
      env,
      stdin: new Blob([JSON.stringify(input)]),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).bytes(),
      new Response(child.stderr).bytes(),
      child.exited,
    ]);
    const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    return { stdout: normal(utf8.decode(stdout)), stderr: normal(utf8.decode(stderr)), code };
  };
  const dispose = async () => {
    try {
      await quietAll(client);
    } finally {
      rig.dispose();
    }
  };
  return { client, cli, normal, dispose };
};

export const compare = async (group: string, key: string, value: unknown) => {
  const file = Bun.file(join(golden, `${group}.json`));
  const values: unknown = await file.json();
  if (!isRecord(values) || !Object.hasOwn(values, key))
    throw new Error(`Missing golden: ${group}/${key}`);
  expect(value).toEqual(values[key]);
};
