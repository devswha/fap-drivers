import { expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { connect } from "../sdk.ts";
import { ThreadId } from "../src/core/primitives/ids.ts";
import { threadPath } from "../src/core/thread-store/store.ts";
import { loadPointers, savePointer } from "../src/device/pointers.ts";
import { makeReach } from "./support/reach.ts";
import { makeRig } from "./support/rig.ts";
import { toolsWith } from "./support/thread-tools.ts";
import { ok } from "./support/client.ts";
const A = "00000000000040008000000000000001",
  U = "01a21400-0000-7000-8000-0000000000a1";
for (const oldGone of [false, true])
  test(`only the close verb can confirm a tools close (cached gone=${oldGone})`, async () => {
    const rig = makeRig();
    try {
      const reach = makeReach(rig, "hc");
      const PATH = reach.program("omo", `echo '[{"id":"${A}","name":"station","online":true}]'`);
      let open = true;
      const ops: unknown[] = [];
      const client = connect({
        env: { ...reach.env, PATH },
        home: rig.base,
        tools: {
          ...toolsWith([]),
          thread_create: async () => ({
            details: { result: { kind: "ok", thread: { device: A, thread: U } } },
          }),
          callById: async (args) => {
            ops.push(args["op"]);
            if (args["op"] === "thread_close") {
              open = false;
              return { details: { result: { kind: "ok", closed: true } } };
            }
            return {
              details: {
                result: {
                  kind: "ok",
                  resolution: "name",
                  thread: { device: A, thread: U, resolution: "id" },
                  items: [],
                },
              },
            };
          },
        },
      });
      const made = ok(await client.device(A).thread_create({ harness: "omo", name: "live" }));
      if (!("monitor" in made)) throw new Error("missing tools receipt");
      const target = made.monitor.target;
      expect((await client.thread_read({ thread: target })).kind).toBe("error");
      const [pointer] = await loadPointers(client.settings.stateDir);
      if (!pointer) throw new Error("missing pointer");
      if (oldGone) await savePointer(client.settings.stateDir, { ...pointer, state: "gone" });
      else expect(pointer.state).toBe("open");
      expect(await client.thread_close({ thread: target })).toMatchObject({
        kind: "ok",
        closed: true,
      });
      expect(ops).toEqual(["thread_read", "thread_close"]);
      expect(open).toBe(false);
    } finally {
      rig.dispose();
    }
  });
test("a reach identity refusal is not a close receipt on a second attempt", async () => {
  const rig = makeRig();
  try {
    const reach = makeReach(rig, "hc");
    const client = reach.client();
    const id = ok(await reach.there.thread_create({ harness: "echo", name: "old-selector" })).thread
      .thread;
    await savePointer(client.settings.stateDir, {
      kind: "reach",
      reach: "hc",
      device: "peer",
      id: U,
      thread: "old-selector",
      harness: "echo",
      state: "open",
      name: "handle",
      idempotency_key: "old",
      last_seen: null,
    });
    for (let i = 0; i < 2; i++)
      expect(await client.thread_close({ thread: U })).toMatchObject({
        kind: "error",
        error: { code: "not_found", details: { reason: "not_a_whole_id" } },
      });
    expect((await loadPointers(client.settings.stateDir))[0]?.state).toBe("open");
    expect(ok(await reach.there.thread_read({ thread: id })).thread.status).toBe("idle");
  } finally {
    rig.dispose();
  }
});

for (const route of ["reach", "tools"] as const)
  test(`a by-id close the device answers not_found retires its gone pointer (${route})`, async () => {
    const rig = makeRig();
    try {
      const reach = makeReach(rig, "hc");
      const PATH = reach.program("omo", `echo '[{"id":"${A}","name":"station","online":true}]'`);
      const asked: unknown[] = [];
      const client =
        route === "reach"
          ? reach.client()
          : connect({
              env: { ...reach.env, PATH },
              home: rig.base,
              tools: {
                ...toolsWith([]),
                thread_create: async () => ({
                  details: { result: { kind: "ok", thread: { device: A, thread: U } } },
                }),
                callById: async (args) => {
                  asked.push(args["op"]);
                  const error = { code: "not_found", message: `No thread has ID ${U}.` };
                  return { details: { result: { kind: "error", error } } };
                },
              },
            });
      const far = join(reach.far, ".local", "state", "fap-drivers");
      if (route === "tools")
        ok(await client.device(A).thread_create({ harness: "omo", name: "x" }));
      else ok(await client.device("peer").thread_create({ harness: "echo", name: "x" }));
      const [pointer] = await loadPointers(client.settings.stateDir);
      if (pointer?.thread === undefined) throw new Error("missing pointer");
      // The device no longer holds the thread, and a full thread_list marked its pointer gone.
      if (route === "reach") rmSync(threadPath(far, ThreadId(pointer.thread)), { recursive: true });
      await savePointer(client.settings.stateDir, { ...pointer, state: "gone" });
      expect(await client.thread_close({ thread: pointer.id })).toMatchObject({
        kind: "ok",
        closed: true,
        reason: "already_closed",
      });
      expect(await loadPointers(client.settings.stateDir)).toEqual([]);
      expect(asked).toEqual(route === "tools" ? ["thread_close"] : []);
    } finally {
      rig.dispose();
    }
  });
