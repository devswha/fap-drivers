import { expect } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { waitForFile } from "../../src/core/disk/files.ts";
import { testEnv, WAIT_MS } from "./client.ts";
import type { Rig } from "./rig.ts";

export const caller = join(import.meta.dir, "writer-call.ts");
export const reached = async (file: string) => expect(await waitForFile(file, WAIT_MS)).toBe(true);
export const startCall = (
  rig: Rig,
  op: string,
  params: object,
  env = testEnv(rig),
  preloads: string[] = [],
) => {
  const proc = Bun.spawn(
    [
      process.execPath,
      ...preloads.flatMap((p) => ["--preload", join(import.meta.dir, p)]),
      caller,
      rig.base,
      op,
      JSON.stringify(params),
    ],
    { env, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 30_000 },
  );
  const done = Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]).then(([code, out, err]) => ({ code, out, err }));
  return { proc, done };
};
export const gateCall = async (
  rig: Rig,
  at: string,
  op: string,
  params: object,
  extra: Record<string, string> = {},
  env = testEnv(rig),
) => {
  const gate = join(rig.base, Bun.randomUUIDv7());
  const call = startCall(rig, op, params, { ...env, ...extra, PAUSE_AT: at, PAUSE_GATE: gate }, [
    "faults.ts",
    "pause-at.ts",
  ]);
  try {
    await Promise.race([
      reached(`${gate}.reached`),
      call.done.then((r) => {
        throw new Error(`call missed ${at}: ${r.out} ${r.err}`);
      }),
    ]);
  } catch (error) {
    if (call.proc.exitCode === null && call.proc.signalCode === null) {
      call.proc.kill("SIGKILL");
      await call.done.catch(() => undefined);
    }
    throw error;
  }
  return {
    ...call,
    release: () => {
      writeFileSync(gate, "");
      return call.done;
    },
  };
};
