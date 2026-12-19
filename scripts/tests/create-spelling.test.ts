import { rmSync } from "node:fs";
import { join } from "node:path";
import * as tail from "../src/core/disk/tail.ts";
import { expect, spyOn, test } from "bun:test";
import { connect } from "../sdk.ts";
import { loadPointers } from "../src/device/pointers.ts";
import { ok } from "./support/client.ts";
import { makeReach } from "./support/reach.ts";
import { makeRig } from "./support/rig.ts";
import { toolsWith } from "./support/thread-tools.ts";

for (const harness of ["omo", "echo"]) {
  test(`a ${harness} claim survives the host gaining a tagged roster name`, async () => {
    const rig = makeRig({ detect: true });
    try {
      const reach = makeReach(rig, "hc");
      const calls: Record<string, unknown>[] = [];
      const tools = toolsWith(calls);
      const env = reach.env;
      const client = () => connect({ env, home: rig.base, tools });
      const asked = { harness, name: "planner", idempotency_key: "held" };
      const old = ok(await client().device("station").thread_create(asked));
      rig.set(
        "FAKE_HC_MACHINES",
        JSON.stringify({
          machines: [{ name: "builder[CLI]", host: "station", state: "connected" }],
        }),
      );
      // The fixture reach reads its roster from the helper's snapshot, not the child environment.
      const relayID = "00000000000040008000000000000002";
      const PATH = reach.program(
        "omo",
        `echo '[{"id":"${relayID}","name":"station","online":true}]'`,
      );
      const newer = connect({
        env: { ...env, PATH, FAKE_HC_MACHINES: process.env["FAKE_HC_MACHINES"] },
        home: rig.base,
        tools,
      });
      const replay = await Promise.all(
        ["station", "builder[CLI]", relayID].map((name) => newer.device(name).thread_create(asked)),
      );
      for (const answer of replay)
        expect(answer).toMatchObject({
          kind: "ok",
          pointer: "pointer" in old ? old.pointer : "",
          thread: { thread: old.thread.thread },
          idempotency_key: "held",
        });
      expect(
        await newer.device("builder[CLI]").thread_create({ ...asked, name: "other" }),
      ).toMatchObject({ kind: "error", error: { code: "idempotency_conflict" } });
      expect(await loadPointers(newer.settings.stateDir)).toHaveLength(1);
      if (harness === "omo")
        expect(calls.filter((call) => call["op"] === "thread_create")).toHaveLength(1);
      else expect(ok(await reach.there.thread_list()).threads).toHaveLength(1);
    } finally {
      rig.dispose();
    }
  });
}

test("a tagged retry overlapping its host's create shares one dispatch", async () => {
  const rig = makeRig({ detect: true });
  const hold = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const waiting = Promise.withResolvers<void>();
  const watch = tail.watchPaths;
  const spy = spyOn(tail, "watchPaths").mockImplementation((paths, ...rest) => {
    const changes = watch(paths, ...rest);
    if (!paths.includes(join(rig.base, "state", "remotes", "locks"))) return changes;
    return {
      ...changes,
      next: () => {
        waiting.resolve();
        return changes.next();
      },
    };
  });
  try {
    const reach = makeReach(rig, "hc");
    const base = toolsWith([]);
    const calls: unknown[] = [];
    const tools = {
      ...base,
      thread_create: async (args: Readonly<Record<string, unknown>>) => {
        calls.push(args);
        if (calls.length === 1) {
          entered.resolve();
          await hold.promise;
        }
        return base.thread_create(args);
      },
    };
    const input = { harness: "omo", name: "kept", idempotency_key: "overlap" };
    const first = connect({ env: reach.env, home: rig.base, tools })
      .device("station")
      .thread_create(input);
    await entered.promise;
    const roster = JSON.stringify({
      machines: [{ name: "builder[CLI]", host: "station", state: "connected" }],
    });
    rig.set("FAKE_HC_MACHINES", roster);
    const PATH = reach.program(
      "omo",
      `echo '[{"id":"00000000000040008000000000000001","name":"station","online":true}]'`,
    );
    const retry = connect({
      env: { ...reach.env, PATH, FAKE_HC_MACHINES: roster },
      home: rig.base,
      tools,
    })
      .device("builder[CLI]")
      .thread_create(input);
    await Promise.race([waiting.promise, retry]);
    hold.resolve();
    const [one, two] = await Promise.all([first, retry]);
    expect(calls).toHaveLength(1);
    const made = ok(one);
    if (!("pointer" in made)) throw new Error("missing pointer");
    expect(two).toMatchObject({
      kind: "ok",
      pointer: made.pointer,
      thread: { thread: made.thread.thread },
    });
  } finally {
    hold.resolve();
    spy.mockRestore();
    rig.dispose();
  }
});

test("a lost tools create reply cannot dispatch another create through a new roster spelling", async () => {
  const rig = makeRig({ detect: true });
  try {
    const reach = makeReach(rig, "hc");
    const calls: unknown[] = [];
    const base = toolsWith([]);
    const tools = {
      ...base,
      thread_create: async (args: Readonly<Record<string, unknown>>) => {
        calls.push({ ...args });
        throw new Error("acknowledgement lost");
      },
    };
    const input = { harness: "omo", name: "kept", idempotency_key: "one" };
    const first = await connect({ env: reach.env, home: rig.base, tools })
      .device("station")
      .thread_create(input);
    expect(first).toMatchObject({
      kind: "error",
      error: { details: { reason: "delivery_unknown" } },
    });
    const roster = JSON.stringify({
      machines: [{ name: "builder[CLI]", host: "station", state: "connected" }],
    });
    rig.set("FAKE_HC_MACHINES", roster);
    const client = connect({
      env: { ...reach.env, FAKE_HC_MACHINES: roster },
      home: rig.base,
      tools,
    });
    const replay = await client.device("builder[CLI]").thread_create(input);
    expect(calls).toHaveLength(1);
    expect(replay).toMatchObject({
      kind: "error",
      error: {
        details: {
          reason: "delivery_unknown",
          pointer: first.kind === "error" ? first.error.details?.["pointer"] : undefined,
          idempotency_key: "one",
        },
      },
    });
  } finally {
    rig.dispose();
  }
});

for (const preIndex of [false, true])
  test(`a spent create key survives retirement under its original spelling (pre-index=${preIndex})`, async () => {
    const rig = makeRig({ detect: true });
    try {
      const reach = makeReach(rig, "hc");
      const calls: Record<string, unknown>[] = [];
      const tools = toolsWith(calls);
      const env = reach.env;
      const original = connect({ env, home: rig.base, tools });
      const asked = { harness: "omo", name: "kept", idempotency_key: "spent" };
      const old = ok(await original.device("STATION.local").thread_create(asked));
      if (!("pointer" in old)) throw new Error("expected a device pointer");
      ok(await original.thread_close({ thread: old.pointer }));
      // A skill from before the spelling index kept the claim and lineage alias when the pointer closed.
      if (preIndex)
        rmSync(join(original.settings.stateDir, "remotes", "retired-keys"), {
          recursive: true,
          force: true,
        });
      expect(await loadPointers(original.settings.stateDir)).toHaveLength(0);
      rig.set(
        "FAKE_HC_MACHINES",
        JSON.stringify({
          machines: [{ name: "builder[CLI]", host: "station", state: "connected" }],
        }),
      );
      // The fixture reach reads its roster from the helper's snapshot, not the child environment.
      const relayID = "00000000000040008000000000000002";
      const PATH = reach.program(
        "omo",
        `echo '[{"id":"${relayID}","name":"station","online":true}]'`,
      );
      const newer = connect({
        env: { ...env, PATH, FAKE_HC_MACHINES: process.env["FAKE_HC_MACHINES"] },
        home: rig.base,
        tools,
      });
      const replay = await newer.device("builder[CLI]").thread_create(asked);
      expect(calls.filter((call) => call["op"] === "thread_create")).toHaveLength(1);
      expect(replay).toMatchObject({
        kind: "ok",
        pointer: old.pointer,
        thread: { thread: old.thread.thread },
      });
      expect(await loadPointers(original.settings.stateDir)).toHaveLength(0);
    } finally {
      rig.dispose();
    }
  });
