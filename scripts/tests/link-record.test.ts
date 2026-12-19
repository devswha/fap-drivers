import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { unlink, symlink } from "node:fs/promises";
import { join } from "node:path";
import { hostId } from "../src/core/host-id.ts";
import { isRecord } from "../src/core/files.ts";
import { linkTo } from "../src/link/link.ts";
import { learn, recordOf, recordPath, STALE_AFTER_MS } from "../src/link/record.ts";
import { ok } from "./support/client.ts";
import { makeReach, type Reach } from "./support/reach.ts";
import { makeRig, type Rig } from "./support/rig.ts";

const REPOSITORY = join(import.meta.dir, "..", "..");

// A clock that moves only when the test moves it, so a record is ten minutes old in one step.
const clockAt = (start: number) => {
  let at = start;
  return { now: () => at, advance: (ms: number) => (at += ms) };
};

for (const transport of ["ssh", "hc"] as const) {
  test(`${transport}: a record older than ten minutes is refreshed by one hello before the call`, async () => {
    const rig = makeRig();
    const reach: Reach = makeReach(rig, transport);
    try {
      const state = reach.client().settings.stateDir;
      const clock = clockAt(Date.parse("2026-11-24T00:00:00.000Z"));
      const link = linkTo(reach.client().settings, "peer", { clock: { now: clock.now } });
      expect((await link.call("thread_list", {})).kind).toBe("ok");
      const learned = await recordOf(state, "peer");
      const afterFirst = reach.starts().length;
      expect((await link.call("thread_list", {})).kind).toBe("ok");
      expect(reach.starts().length - afterFirst).toBe(1);
      clock.advance(STALE_AFTER_MS + 1);
      expect((await link.call("thread_list", {})).kind).toBe("ok");
      expect(reach.starts().length - afterFirst).toBe(3);
      const refreshed = await recordOf(state, "peer");
      expect(refreshed?.checked_at).not.toBe(learned?.checked_at);
      await link.close();
    } finally {
      rig.dispose();
    }
  }, 30_000);
}

test("an op the record's ops lack is refused before it is sent", async () => {
  const rig = makeRig();
  const reach: Reach = makeReach(rig, "ssh");
  try {
    const settings = reach.client().settings;
    const known = {
      link: 1,
      access: "full",
      preset_ceiling: "full-access",
      ops: ["thread_list"],
      skill_head: "abc1234",
      host_id: "host-a",
    } as const;
    await learn(settings, "peer", known, Date.now);
    const link = linkTo(settings, "peer");
    const before = reach.starts().length;
    const answer = await link.call("thread_read", { thread: "t0001" });
    if (answer.kind !== "error") throw new Error("expected a refusal");
    expect(answer.error).toMatchObject({
      code: "unsupported",
      details: { op: "thread_read", host_revision: "abc1234" },
    });
    expect(answer.error.next_action).toContain('device("peer").install()');
    expect(reach.starts().length).toBe(before);
    await link.close();
  } finally {
    rig.dispose();
  }
}, 30_000);

test("a device name that now reaches a different host is refused before any call", async () => {
  const rig = makeRig();
  const reach: Reach = makeReach(rig, "ssh");
  try {
    const state = reach.client().settings.stateDir;
    const clock = clockAt(Date.parse("2026-11-24T00:00:00.000Z"));
    const link = linkTo(reach.client().settings, "peer", { clock: { now: clock.now } });
    expect((await link.call("thread_list", {})).kind).toBe("ok");
    const first = await hostId(reach.there.settings);
    clock.advance(STALE_AFTER_MS + 1);
    const second = join(rig.base, "far2");
    mkdirSync(join(second, ".agents", "skills"), { recursive: true });
    symlinkSync(REPOSITORY, join(second, ".agents", "skills", "omo-harness"));
    const repointed = linkTo(reach.client({ FAKE_REMOTE_HOME: second }).settings, "peer", {
      clock: { now: clock.now },
    });
    const before = reach.starts().length;
    const answer = await repointed.call("thread_list", {});
    if (answer.kind !== "error") throw new Error("expected a refusal");
    expect(answer.error).toMatchObject({
      code: "device_unavailable",
      details: { reason: "host_changed", recorded_host_id: first },
    });
    const details = answer.error.details;
    if (!isRecord(details)) throw new Error("expected details");
    expect(details["reported_host_id"]).not.toBe(first);
    expect(answer.error.next_action).toContain(recordPath(state, "peer"));
    expect(reach.starts().length - before).toBe(1);
    await link.close();
  } finally {
    rig.dispose();
  }
}, 30_000);

test("a legacy host's Unknown call answer becomes unsupported naming install()", async () => {
  const rig = makeRig();
  const reach: Reach = makeReach(rig, "ssh");
  const old = join(rig.base, "previous");
  const installed = join(reach.far, ".agents", "skills", "omo-harness");
  await Bun.$`git worktree add --quiet --detach ${old} 3112847`;
  try {
    await unlink(installed);
    await symlink(old, installed);
    const link = linkTo(reach.client().settings, "peer");
    expect(await link.hello()).toEqual({ legacy: true });
    const record = await recordOf(reach.client().settings.stateDir, "peer");
    expect(record).toMatchObject({ legacy: true });
    expect(record?.ops).toBeUndefined();
    const answer = await link.call("devices", {});
    if (answer.kind !== "error") throw new Error("expected a refusal");
    expect(answer.error).toMatchObject({ code: "unsupported", details: { op: "devices" } });
    expect(answer.error.next_action).toContain('device("peer").install()');
    await link.close();
  } finally {
    await Bun.$`git worktree remove --force ${old}`;
    rig.dispose();
  }
}, 30_000);

// A reach whose first hello is answered by `answer`, a shell line that finds the stand-in as
// "$real", in place of the device; it counts every create it carries to the device.
const firstHello = (rig: Rig, reach: Reach, answer: string) => {
  const once = join(rig.base, "hello-answered");
  const writes = join(rig.base, "create-dispatches");
  const PATH = reach.program(
    "ssh",
    `real='${join(rig.base, "reach-bin", "ssh")}'\ncase "$*" in *thread_create*) echo create >>'${writes}';; *" sh 'hello'") [ -e '${once}' ] || { : >'${once}'; ${answer}; };; esac\nexec "$real" "$@"`,
  );
  const creates = async () =>
    existsSync(writes) ? (await Bun.file(writes).text()).trim().split("\n") : [];
  return { PATH, creates };
};

// The first hello brings no answer back: its reply is lost after it ran on the device, or what
// came back is not JSON. The keyed create behind it is never sent, so its retry under the same
// key sends that create instead of looking it up.
for (const [fault, answer] of [
  ["whose answer is lost", '"$real" "$@" >/dev/null 2>&1; exit 255'],
  ["answered with what is not JSON", "echo 'Welcome to peer'; exit 0"],
] as const) {
  test(`a hello ${fault} fails the call with nothing sent or recorded, and the retry sends one create`, async () => {
    const rig = makeRig();
    const reach: Reach = makeReach(rig, "ssh");
    try {
      const { PATH, creates } = firstHello(rig, reach, answer);
      const caller = reach.client({ PATH });
      const params = { harness: "echo", name: "keyed", idempotency_key: "key-1" };

      const first = await caller.device("peer").thread_create(params);
      if (first.kind !== "error") throw new Error("expected a refusal");
      expect(first.error).toMatchObject({
        code: "device_unavailable",
        details: { reason: "hello_failed" },
      });
      expect(await creates()).toEqual([]);
      expect(await recordOf(caller.settings.stateDir, "peer")).toBeUndefined();

      const second = ok(await caller.device("peer").thread_create(params));
      expect(await creates()).toEqual(["create"]);
      const there = ok(await reach.there.thread_list({ all_scope: true })).threads;
      expect(there.map((row) => row.thread)).toEqual([second.thread.thread]);
    } finally {
      rig.dispose();
    }
  }, 30_000);
}

// Only a skill that runs there answers in JSON, so an answer that is no hello is a skill from
// before the handshake: the call it gates is sent, and no op list is recorded.
test("a hello answered with JSON that is no hello is an older skill's, and the call is sent", async () => {
  const rig = makeRig();
  const reach: Reach = makeReach(rig, "ssh");
  try {
    const refusal =
      '{"kind":"error","error":{"code":"invalid_arguments","message":"Expected an object."}}';
    const { PATH, creates } = firstHello(rig, reach, `echo '${refusal}'; exit 0`);
    const caller = reach.client({ PATH });

    const made = ok(await caller.device("peer").thread_create({ harness: "echo", name: "older" }));

    expect(await creates()).toEqual(["create"]);
    const record = await recordOf(caller.settings.stateDir, "peer");
    expect(record).toMatchObject({ legacy: true });
    expect(record?.ops).toBeUndefined();
    const there = ok(await reach.there.thread_list({ all_scope: true })).threads;
    expect(there.map((row) => row.thread)).toEqual([made.thread.thread]);
  } finally {
    rig.dispose();
  }
}, 30_000);

test("a successful install keeps the record's host id and drops what was learned", async () => {
  const rig = makeRig();
  const reach: Reach = makeReach(rig, "ssh");
  try {
    const state = reach.client().settings.stateDir;
    const link = linkTo(reach.client().settings, "peer");
    await link.hello();
    const record = await recordOf(state, "peer");
    expect(record?.ops).toBeDefined();
    const bin = join(rig.base, "install-bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(
      join(bin, "git"),
      [
        "#!/bin/sh",
        'case " $* " in',
        '  *" rev-parse "*) echo abc1234 ;;',
        '  *" clone "*) for last; do :; done; mkdir -p "$last/.git" ;;',
        "esac",
        "exit 0",
        "",
      ].join("\n"),
    );
    chmodSync(join(bin, "git"), 0o755);
    writeFileSync(join(bin, "bun"), "#!/bin/sh\nexit 1\n");
    chmodSync(join(bin, "bun"), 0o755);
    const installer = reach.client({ PATH: `${bin}:${reach.env["PATH"] ?? ""}` });
    const installed = ok(await installer.device("peer").install());
    expect(installed.ok).toBe(true);
    const kept = await recordOf(state, "peer");
    expect(Object.keys(kept ?? {})).toEqual(["host_id"]);
    expect(kept?.host_id).toBe(record?.host_id);
    await link.close();
  } finally {
    rig.dispose();
  }
}, 30_000);
