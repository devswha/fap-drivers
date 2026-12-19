import { afterEach, beforeEach, expect, test } from "bun:test";
import { cp, symlink, unlink } from "node:fs/promises";
import { basename, join } from "node:path";
import { eventsFile } from "../src/core/events.ts";
import { ThreadId, TurnId } from "../src/core/ids.ts";
import { threadPath } from "../src/core/store.ts";
import { linkTo } from "../src/link/link.ts";
import { localLink } from "../src/link/local.ts";
import { op_list } from "../src/ops/index.ts";
import { makeReach, type Reach } from "./support/reach.ts";
import { makeRig, type Rig } from "./support/rig.ts";

let rig: Rig;
let reach: Reach;
beforeEach(() => {
  rig = makeRig();
  reach = makeReach(rig, "ssh");
});
afterEach(() => rig.dispose());

for (const device of ["local", "peer"]) {
  test(`${device}: hello advertises the callable catalog and thread_list returns the device scope`, async () => {
    const link = linkTo(reach.client().settings, device);
    const hello = await link.hello();
    expect(hello).toMatchObject({
      link: 1,
      ops: op_list().map((op) => op.name),
      access: "full",
      preset_ceiling: "full-access",
    });
    expect(await link.call("thread_list", { all_scope: true })).toEqual({
      kind: "ok",
      threads: [],
      scope: "all",
      ...(device === "local" ? {} : { device }),
    });
    expect(reach.starts().length).toBe(device === "local" ? 0 : 2);
    await link.close();
  });

  test(`${device}: subscribe yields the starting cursor, the stored event and idle`, async () => {
    const dir = await rig.thread({ mode: "print" });
    const thread = ThreadId(basename(dir));
    const event = {
      kind: "assistant" as const,
      seq: 9,
      turn_id: TurnId("t0001"),
      at: "2026-01-01T00:00:00.000Z",
      text: "reply",
    };
    await Bun.write(eventsFile(dir), JSON.stringify(event) + "\n");
    if (device !== "local")
      await cp(dir, threadPath(reach.there.settings.stateDir, thread), { recursive: true });
    const link = linkTo(reach.client().settings, device);
    const delivered = await Array.fromAsync(
      link.subscribe({ thread, all_scope: true, from_seq: 9, until_idle: true }),
    );
    expect(delivered).toEqual([{ kind: "cursor", seq: 8 }, event, { kind: "idle" }]);
    await link.close();
  });
}

test("strict local calls parse the JSON form, just as a receiver does", async () => {
  const link = localLink(reach.client().settings, { strict: true });
  expect(await link.call("thread_list", { toJSON: () => ({ all_scope: true }) })).toEqual({
    kind: "ok",
    threads: [],
    scope: "all",
  });
});

test("hello against revision 3112847 answers { legacy: true }", async () => {
  const old = join(rig.base, "previous");
  const installed = join(reach.far, ".agents", "skills", "omo-harness");
  await Bun.$`git worktree add --quiet --detach ${old} 3112847`;
  try {
    await unlink(installed);
    await symlink(old, installed);
    expect(await linkTo(reach.client().settings, "peer").hello()).toEqual({ legacy: true });
  } finally {
    await Bun.$`git worktree remove --force ${old}`;
  }
});

test("reach exit 255 answers device_unavailable, not legacy", async () => {
  const link = linkTo(reach.client({ FAKE_REACH_FAIL: "255" }).settings, "peer");
  expect(await link.call("thread_list", {})).toMatchObject({
    kind: "error",
    error: {
      code: "device_unavailable",
      details: { device: "peer", output: "connect to host: timed out" },
    },
  });
  expect(await link.hello().catch((error: unknown) => error)).toMatchObject({
    body: { code: "device_unavailable" },
  });
});
