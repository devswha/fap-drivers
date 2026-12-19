import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { readLock } from "../src/core/process/lock.ts";
import { reached, startCall } from "./support/call-gate.ts";
import { clientFor, quiet, testEnv } from "./support/client.ts";
import { noProcfs } from "./support/ps-gate.ts";
import { makeRig } from "./support/rig.ts";

// One call reads its thread several times (its status, the turn it opens, the runner it may
// start) and each read names the same runner. On the `ps` backend every identity lookup is a
// process start, so one call asks `ps` about that runner once, however many reads name it.
const countingPs = (base: string, log: string): string => {
  const bin = join(base, "counting-ps");
  mkdirSync(bin, { recursive: true });
  const script = [
    "#!/bin/sh",
    `echo "$PPID $*" >> '${log}'`,
    'for real in /bin/ps /usr/bin/ps; do [ -x "$real" ] && break; done',
    'exec "$real" "$@"',
  ].join("\n");
  writeFileSync(join(bin, "ps"), `${script}\n`);
  chmodSync(join(bin, "ps"), 0o755);
  return bin;
};

test("one follow-up send identifies its runner once", async () => {
  const rig = makeRig();
  rig.hold();
  const dir = await rig.thread({ mode: "print" });
  const thread = basename(dir);
  const env = { ...testEnv(rig), ...noProcfs(rig.base) };
  try {
    const first = await startCall(rig, "thread_send", { thread, message: "held" }, env).done;
    expect(first.code, first.err).toBe(0);
    await reached(rig.held);
    const runner = (await readLock(dir))?.pid;
    const log = join(rig.base, "ps-calls");
    const bin = countingPs(rig.base, log);

    const send = startCall(
      rig,
      "thread_send",
      { thread, message: "after", delivery: "follow_up" },
      { ...env, PATH: `${bin}:${env["PATH"] ?? ""}` },
    );
    const done = await send.done;

    expect(done.code, done.err).toBe(0);
    const asked = (existsSync(log) ? readFileSync(log, "utf8") : "")
      .split("\n")
      .filter((line) => line.startsWith(`${send.proc.pid} `) && line.endsWith(`-p ${runner}`));
    expect(asked).toHaveLength(1);
  } finally {
    rig.release();
    await quiet(clientFor(rig), thread);
    rig.dispose();
  }
}, 30_000);
