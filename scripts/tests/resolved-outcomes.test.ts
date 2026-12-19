import { expect, test } from "bun:test";
import { connect } from "../sdk.ts";
import { ok } from "./support/client.ts";
import { makeReach } from "./support/reach.ts";
import { makeRig } from "./support/rig.ts";
import { toolsWith } from "./support/thread-tools.ts";

const machine = "00000000000040008000000000000002";
const thread = "01a21400-0000-7000-8000-0000000000a1";
const label = "Desktop on bench.local";

for (const [form, prefix] of [
  ["qualified", "local/"],
  ["legacy", "Desktop on bench.local/"],
  ["bare", ""],
] as const) {
  test(`${form} whole, prefix, name, ambiguous title and absent ID`, async () => {
    const rig = makeRig();
    try {
      const reach = makeReach(rig, "hc");
      const client = reach.client({ FAP_DRIVERS_MACHINE: "bench" });
      const missing = Bun.randomUUIDv7();
      const { thread: id } = ok(
        await client.thread_create({ harness: "echo", name: "planner" }),
      ).thread;
      const decoy = ok(await client.thread_create({ harness: "echo", name: missing })).thread
        .thread;
      await rig.thread({ mode: "print" });
      await rig.thread({ mode: "print" });
      for (const [suffix, expected] of [
        [id, id],
        [id.slice(0, 26), prefix ? "not_a_whole_id" : id],
        ["planner", prefix ? "not_a_whole_id" : id],
        ["echo", prefix ? "not_a_whole_id" : "ambiguous_target"],
        [missing, prefix ? "not_found" : decoy],
      ] as const) {
        const read = await client.thread_read({ thread: prefix + suffix });
        const actual =
          read.kind === "error"
            ? read.error.details?.["reason"] === "not_a_whole_id"
              ? "not_a_whole_id"
              : read.error.code
            : read.thread.thread;
        expect(actual).toBe(expected);
      }
    } finally {
      rig.dispose();
    }
  });
}

const writes = [
  ["thread_create", "gateway_schema_too_new", "unsupported"],
  ["thread_create", "prompt_not_started", "opened"],
  ["thread_create", "transport_closed", "delivery_unknown"],
  ["thread_send", "expected_turn_mismatch", "expected_turn_mismatch"],
  ["thread_send", "transport_closed", "delivery_unknown"],
  ["thread_interrupt", "no_active_turn", "unsupported"],
  ["thread_close", "transport_closed", "delivery_unknown"],
  ["thread_rename", "name_conflict", "name_conflict"],
  ["thread_set_model", "thinking_level_unsupported", "delivery_unknown"],
  ["thread_set_reasoning", "thinking_level_unsupported", "thinking_level_unsupported"],
] as const;
for (const form of ["canonical", "legacy", "bare"] as const)
  for (const [op, code, wanted] of writes)
    test(`${form}: ${op}/${code} on the resolved relay`, async () => {
      const rig = makeRig({ detect: true });
      try {
        const reach = makeReach(rig, "hc");
        const PATH = reach.program(
          "omo",
          `printf '%s\n' '[{"id":"${machine}","name":"${label}","online":true}]'`,
        );
        const dispatches: Readonly<Record<string, unknown>>[] = [];
        const fail = async (args: Readonly<Record<string, unknown>>) => {
          dispatches.push(args);
          if (op === "thread_create" && code === "transport_closed")
            throw new Error("open accepted; acknowledgement lost");
          return {
            details: {
              result: {
                kind: "error",
                error: {
                  code,
                  message: code,
                  ...(wanted === "opened" && {
                    details: { thread, device: machine },
                    next_action: "Read, then send.",
                  }),
                },
              },
            },
          };
        };
        const tools = {
          ...toolsWith([]),
          thread_create: fail,
          callById: fail,
          thread_read: async (args: Readonly<Record<string, unknown>>) => {
            expect(args["thread"]).toBe(`${machine}/planner`);
            return { details: { result: { kind: "ok", thread, device: machine, items: [] } } };
          },
        };
        const client = connect({ env: { ...reach.env, PATH }, home: rig.base, tools });
        const spelling = form === "canonical" ? machine : form === "legacy" ? label : "bench";
        const address = form === "bare" ? "planner" : `${spelling}/${thread}`;
        const caller = form === "bare" ? client.device(spelling) : client;
        const ask = () => {
          switch (op) {
            case "thread_create":
              return client.device(spelling).thread_create({
                harness: "omo",
                name: "worker",
                prompt: "go",
                idempotency_key: "one",
              });
            case "thread_send":
              return caller.thread_send({ thread: address, message: "go" });
            case "thread_interrupt":
              return caller.thread_interrupt({ thread: address, turn_id: "t0002" });
            case "thread_close":
              return caller.thread_close({ thread: address });
            case "thread_rename":
              return caller.thread_rename({ thread: address, name: "after" });
            case "thread_set_model":
              return caller.thread_set_model({ thread: address, model: "new" });
            case "thread_set_reasoning":
              return caller.thread_set_reasoning({ thread: address, level: "high" });
            default:
              return op satisfies never;
          }
        };
        const first = await ask();
        if (wanted === "opened")
          expect(first).toMatchObject({
            kind: "ok",
            pointer: expect.any(String),
            idempotency_key: "one",
            thread: { thread },
            prompt: { delivery: "failed", next_action: "Read, then send." },
          });
        else if (wanted === "delivery_unknown")
          expect(first).toMatchObject({
            kind: "error",
            error: { code: "device_unavailable", details: { reason: wanted } },
          });
        else
          expect(first).toMatchObject({
            kind: "error",
            error: { code: wanted, details: { tool_code: code } },
          });
        expect(dispatches).toHaveLength(1);
        expect(dispatches[0]).toMatchObject({
          device: machine,
          ...(op !== "thread_create" && { op, thread }),
          ...(op === "thread_interrupt" && { turn_id: "t0002" }),
        });
        if (op === "thread_create" && code === "transport_closed") {
          if (first.kind !== "error") throw new Error("expected missing acknowledgement");
          const pointer = first.error.details?.["pointer"];
          if (typeof pointer !== "string") throw new Error("missing pointer");
          const read = await client.thread_read({ thread: pointer });
          if (read.kind !== "error") throw new Error("expected unresolved pointer");
          for (const error of [first.error, read.error]) {
            expect(error.details).toMatchObject({
              reason: "delivery_unknown",
              idempotency_key: "one",
              pointer,
            });
            expect(error.next_action).toMatch(/receipt|recover/i);
            expect(error.next_action).not.toMatch(/(?:repeat|retry) thread_create/i);
          }
          expect(dispatches).toHaveLength(1);
        }
        if (op === "thread_send" && wanted === "delivery_unknown") {
          const key = first.kind === "error" ? first.error.details?.["idempotency_key"] : undefined;
          expect(key).toBeString();
          if (typeof key !== "string") throw new Error("missing dispatch key");
          expect(dispatches.map((entry) => entry["idempotency_key"])).toEqual([key]);
          expect(
            await caller.thread_send({ thread: address, message: "go", idempotency_key: key }),
          ).toMatchObject({ kind: "error", error: { details: { reason: "delivery_unknown" } } });
          expect(dispatches.map((entry) => entry["idempotency_key"])).toEqual([key]);
        }
      } finally {
        rig.dispose();
      }
    });
