import { expect, test } from "bun:test";
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { now, waitForFile, writeJson } from "../src/core/files.ts";
import { TurnId } from "../src/core/ids.ts";
import { claimLock } from "../src/core/lock.ts";
import { threadPath } from "../src/core/store.ts";
import { claimTurn, finishTurn, turnFiles } from "../src/core/turns.ts";
import { ok, quiet, WAIT_MS } from "./support/client.ts";
import { FAKE_OMO, omoClient, standInOmo } from "./support/omo-stand-in.ts";
import { makeRig } from "./support/rig.ts";

const device = "00000000000040008000000000000002";
const turn = TurnId("t0001");

test("confirmed relay close returns a warning if its local finalization fails", async () => {
  const rig = makeRig();
  const omo = standInOmo(rig, "unused", false, { code: 1 });
  const client = omoClient(rig, omo);
  const { thread } = ok(
    await client.device(device).thread_create({ harness: "omo", prompt: "one" }),
  ).thread;
  const dir = join(client.settings.stateDir, "threads", thread);
  try {
    await quiet(client, thread);
    writeFileSync(
      omo,
      `#!/bin/sh\nout=$("${FAKE_OMO}" "$@") || exit $?
case "$*" in *"remote close"*) chmod 0555 "${dir}";; esac
printf '%s' "$out"\n`,
    );
    expect(await client.thread_close({ thread })).toMatchObject({
      kind: "ok",
      thread,
      closed: true,
      reason: "closed",
      warning: expect.any(String),
    });
    chmodSync(dir, 0o755);
    writeFileSync(
      omo,
      `#!/bin/sh\ncase "$*" in *"remote close"*) exit 255;; esac\nexec "${FAKE_OMO}" "$@"\n`,
    );
    expect(await client.thread_close({ thread })).toMatchObject({
      kind: "ok",
      thread,
      closed: true,
    });
  } finally {
    chmodSync(dir, 0o755);
    rig.dispose();
  }
});

test("declined force-close reports a lost turn without an interrupt answer as unknown", async () => {
  const rig = makeRig();
  const client = omoClient(
    rig,
    standInOmo(rig, "remote close", false, {
      code: 0,
      stdout: '{"kind":"ok","closed":false,"reason":"not_live"}',
    }),
  );
  try {
    const { thread } = ok(await client.thread_create({ harness: "omo", name: "job" })).thread;
    const dir = threadPath(client.settings.stateDir, thread);
    await writeJson(join(dir, "session.json"), { id: "session" });
    await rig.queue(dir, "active");
    await claimTurn(dir, turn);
    await claimLock(dir, { at: now(), pid: process.pid });
    const interrupt = waitForFile(turnFiles(dir, turn).interrupt, WAIT_MS);
    const closing = client.thread_close({ thread, force: true });
    expect(await interrupt).toBe(true);
    await finishTurn(dir, { turn_id: turn, status: "lost", response: "", ended_at: now() });
    const result = await closing;
    if (result.kind !== "error") throw new Error("expected close refusal");
    expect(result.error.details?.["unknown_turns"]).toEqual([turn]);
    expect(result.error.details?.["unchanged_turns"] ?? []).toEqual([]);
    expect(result.error.next_action).toMatch(/read/i);
    expect(result.error.next_action).not.toMatch(/again/i);
  } finally {
    rig.dispose();
  }
});

for (const interrupted of [true, false]) {
  test(`interrupt ${interrupted} answers while a processed steer reply is held`, async () => {
    const rig = makeRig();
    rig.hold();
    const gate = join(rig.base, "steer-release");
    const files = join(import.meta.dir, "../src/core/files.ts");
    const omo = standInOmo(rig, "unused", false, { code: 1 });
    writeFileSync(
      omo,
      `#!/bin/sh
case "$*" in
  *"--steer"*) out=$("${FAKE_OMO}" "$@") || exit $?
    touch "${gate}.held"
    bun -e 'import {waitForFile} from ${JSON.stringify(files)}; process.exit(await waitForFile(${JSON.stringify(gate)}, 45000) ? 0 : 1)' || exit $?
    printf '%s' "$out";;
  *"remote sessions"*) out=$("${FAKE_OMO}" "$@") || exit $?
    case "$out" in *'"state": "running"'*) :;; *) touch "${gate}.idle";; esac
    printf '%s\\n' "$out";;
  *"remote interrupt"*) echo '{"kind":"ok","interrupted":${interrupted}}';;
  *) exec "${FAKE_OMO}" "$@";;
esac\n`,
    );
    const client = omoClient(rig, omo);
    const { thread } = ok(
      await client.device(device).thread_create({ harness: "omo", prompt: "first" }),
    ).thread;
    const params = { thread, message: "once", delivery: "steer", idempotency_key: "s" } as const;
    try {
      expect(await waitForFile(rig.held, WAIT_MS)).toBe(true);
      const sending = client.thread_send(params);
      expect(await waitForFile(`${gate}.held`, WAIT_MS)).toBe(true);
      rig.release();
      expect(await waitForFile(`${gate}.idle`, WAIT_MS)).toBe(true);
      expect(await sending).toMatchObject({ status: "pending" });
      expect(await client.thread_interrupt({ thread })).toMatchObject({
        kind: "ok",
        interrupted,
        turn_id: turn,
      });
      expect(ok(await client.thread_read({ thread })).turn?.status).toBe(
        interrupted ? "interrupted" : "running",
      );
      if (!interrupted) writeFileSync(gate, "");
      await quiet(client, thread);
      expect(await client.thread_send(params)).toMatchObject({
        thread,
        turn_id: turn,
        delivery: interrupted ? "uncertain" : "steer",
      });
    } finally {
      rig.release();
      writeFileSync(gate, "");
      await quiet(client, thread);
      rig.dispose();
    }
  }, 50_000);
}
