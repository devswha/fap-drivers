import { expect, test } from "bun:test";
import { join } from "node:path";
import { connect } from "../sdk.ts";
import { makeReach } from "./support/reach.ts";
import { makeRig } from "./support/rig.ts";
import { toolsWith } from "./support/thread-tools.ts";
import { ok } from "./support/client.ts";
const A = "00000000000040008000000000000001",
  B = "00000000000040008000000000000002",
  U = "01a21400-0000-7000-8000-0000000000a1";
for (const mode of ["remote answer", "local list", "self roster", "no owner"])
  test(`portable tools owner: ${mode}`, async () => {
    const rig = makeRig();
    try {
      const reach = makeReach(rig, "hc");
      const rows = (self: string) =>
        `echo '${JSON.stringify([A, B].map((id) => ({ id, name: id === B ? "station" : "creator", online: true, self: id === self })))}'`;
      const explicit = mode === "remote answer";
      const env = {
        ...reach.env,
        FAP_DRIVERS_MACHINE: "shared-hostname",
        ...(mode === "self roster" || mode === "local list"
          ? { PATH: reach.program("omo", rows(A)) }
          : {}),
      };
      const client = connect({
        home: rig.base,
        env,
        tools: {
          ...toolsWith([]),
          thread_create: async () => ({
            details: {
              result: {
                kind: "ok",
                thread: { thread: U, ...(explicit || mode === "local list" ? { device: A } : {}) },
              },
            },
          }),
          thread_list: async () => ({
            details: {
              result: { kind: "ok", threads: [{ device: A, thread: U, status: "idle" }] },
            },
          }),
        },
      });
      const made = await (explicit ? client.device("station") : client).thread_create({
        harness: "omo",
        prompt: "start",
        idempotency_key: "one",
      });
      if (mode === "no owner") {
        expect(made).toMatchObject({
          kind: "error",
          error: {
            details: {
              reason: "delivery_unknown",
              pointer: expect.any(String),
              idempotency_key: "one",
            },
          },
        });
        return;
      }
      const creation = ok(made);
      if (!("monitor" in creation)) throw new Error("expected a tools monitor");
      const targets = [
        creation.monitor.target,
        creation.prompt?.monitor.target,
        ok(await client.thread_list()).threads[0]?.thread,
      ];
      const called: unknown[] = [];
      const reader = connect({
        home: reach.far,
        state_dir: join(reach.far, "reader"),
        env: { ...env, PATH: reach.program("omo", rows(B)) },
        tools: {
          ...toolsWith([]),
          callById: async (args) => {
            called.push([args["device"], args["thread"]]);
            return { details: { result: { kind: "ok", thread: U, items: [] } } };
          },
        },
      });
      for (const target of targets) {
        if (!target) throw new Error("missing portable address");
        ok(await reader.thread_read({ thread: target }));
      }
      expect(called).toEqual([
        [A, U],
        [A, U],
        [A, U],
      ]);
    } finally {
      rig.dispose();
    }
  });
