import { expect, test } from "bun:test";
import { recordOf } from "../src/link/record.ts";
import { setCeilings } from "./support/ceilings.ts";
import { ok, refusal } from "./support/client.ts";
import { CHOOSING, makeReach, pipeOpens } from "./support/reach.ts";
import { makeRig } from "./support/rig.ts";

// The caller's half of another machine's ceilings (link/ceiling.ts): what that host's hello
// reported is checked before a call goes out, on either route, and the far host checks again.

const NOT_SENT = "Nothing was sent.";

for (const [route, extra] of [
  ["per-call", {}],
  ["pipe", CHOOSING],
] as const) {
  test(`${route}: a far host at access read has a create refused by the caller, never sent`, async () => {
    const rig = makeRig();
    const reach = makeReach(rig, "ssh");
    try {
      setCeilings(reach.far, JSON.stringify({ access: "read" }));
      const client = reach.client(extra);
      const far = client.device("far-box");
      ok(await far.thread_list({}));
      const before = reach.starts().length;

      const created = await far.thread_create({ harness: "echo", name: "nope" });
      expect(refusal(created)).toEqual({ code: "scope_denied", reason: "access_ceiling" });
      if (created.kind !== "error") throw new Error("expected a refusal");
      expect(created.error.message).toContain(NOT_SENT);
      expect(created.error.details).toMatchObject({
        device: "far-box",
        op: "thread_create",
        access: "operate",
        ceiling: "read",
      });
      expect(reach.starts().length).toBe(before);
      expect(ok(await reach.there.thread_list({})).threads).toEqual([]);
      if (route === "pipe") expect(pipeOpens(reach)).toBeGreaterThan(0);
      else
        expect(await recordOf(client.settings.stateDir, "far-box")).toMatchObject({
          access: "read",
          preset_ceiling: "full-access",
        });
      await client.close();
    } finally {
      rig.dispose();
    }
  }, 30_000);
}

test("a far host's preset ceiling: a create above it is refused unsent, one that names none runs under it", async () => {
  const rig = makeRig();
  const reach = makeReach(rig, "ssh");
  try {
    setCeilings(reach.far, JSON.stringify({ preset_ceiling: "accept-edits" }));
    const client = reach.client();
    const far = client.device("far-box");
    ok(await far.thread_list({}));

    const above = await far.thread_create({ harness: "echo", permission_preset: "auto" });
    const argued = await far.thread_create({ harness: "echo", extra_args: ["--yolo"] });
    expect(
      [above, argued].map((answer) => answer.kind === "error" && answer.error.details),
    ).toMatchObject([
      {
        reason: "preset_ceiling",
        device: "far-box",
        field: "permission_preset",
        ceiling: "accept-edits",
      },
      { reason: "preset_ceiling", device: "far-box", field: "extra_args" },
    ]);
    expect(ok(await reach.there.thread_list({})).threads).toEqual([]);

    const made = ok(await far.thread_create({ harness: "echo", name: "under" }));
    expect(made.thread.permission_preset).toBe("accept-edits");
    await client.close();
  } finally {
    rig.dispose();
  }
}, 30_000);

test("a far host refuses an op above its ceiling itself when the caller has not learned it yet", async () => {
  const rig = makeRig();
  const reach = makeReach(rig, "ssh");
  try {
    const client = reach.client();
    const far = client.device("far-box");
    ok(await far.thread_list({}));
    // Lowered after the caller's last hello: its fresh record still says full, so the call goes
    // out and the far host's own dispatch refuses it.
    setCeilings(reach.far, JSON.stringify({ access: "read" }));
    const created = await far.thread_create({ harness: "echo", name: "late" });
    expect(refusal(created)).toEqual({ code: "scope_denied", reason: "access_ceiling" });
    if (created.kind !== "error") throw new Error("expected a refusal");
    expect(created.error.message).not.toContain(NOT_SENT);
    expect(ok(await reach.there.thread_list({})).threads).toEqual([]);
    await client.close();
  } finally {
    rig.dispose();
  }
}, 30_000);
