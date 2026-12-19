import { expect, test } from "bun:test";
import { chmodSync, existsSync } from "node:fs";
import { join } from "node:path";
import { makeReach } from "./support/reach.ts";
import { sealPointersLine, unsealPointers } from "./support/pointer-seal.ts";
import { makeRig } from "./support/rig.ts";
import { clientFor, ok, quiet, WAIT_MS } from "./support/client.ts";
import { waitForFile } from "../src/core/disk/files.ts";
import { receiptFrom } from "../src/core/primitives/result.ts";

import { confirmed, sent, view } from "./support/receipt-fixtures.ts";

for (const op of [
  "create",
  "fork",
  "send",
  "steer",
  "interrupt",
  "close",
  "rename",
  "set_model",
  "set_reasoning",
] as const) {
  for (const effect of ["confirmed", "refused", "unknown", "unchanged"] as const) {
    if (effect === "unchanged" && op !== "close" && op !== "interrupt") continue;
    for (const cache of ["writable", "unwritable"] as const) {
      const prior = op === "interrupt" || op === "close" ? "no key input" : "fresh key";
      test(`${op}: ${prior}, ${effect} receiver, ${cache} pointer`, async () => {
        const rig = makeRig();
        const reach = makeReach(rig, "hc");
        const remotes = join(rig.base, "state", "remotes");
        const fixture = (body: object, readonly: boolean) =>
          reach
            .client({
              PATH: reach.program(
                "hc",
                `${readonly ? sealPointersLine(remotes) : ":"}\nprintf '%s' '${JSON.stringify(body)}'`,
              ),
            })
            .device("peer");
        const key = { idempotency_key: "k" };
        try {
          if (op !== "create" && op !== "fork") {
            ok(
              await fixture({ kind: "ok", thread: view }, false).thread_create({
                harness: "fixture",
                name: view.name,
              }),
            );
          }
          const body =
            effect === "confirmed"
              ? { kind: "ok", ...confirmed[op] }
              : effect === "unchanged"
                ? {
                    kind: "ok",
                    thread: view.thread,
                    ...(op === "close"
                      ? { closed: false, reason: "turn_running" }
                      : { interrupted: false, turn_id: sent.turn_id }),
                  }
                : {
                    kind: "error",
                    error: {
                      code:
                        effect === "refused"
                          ? "not_found"
                          : op === "fork"
                            ? "idempotency_conflict"
                            : "unsupported",
                      message: effect,
                      next_action:
                        op === "fork"
                          ? "Create the fork again with a new idempotency_key."
                          : "Retry with a new key.",
                      ...(op === "fork" && effect === "unknown"
                        ? { details: { reason: "fork_indeterminate", stored: null } }
                        : {}),
                    },
                  };
          const client = fixture(body, cache === "unwritable");
          const thread = view.thread;
          const result = await (op === "create" || op === "fork"
            ? client.thread_create({
                harness: "fixture",
                name: view.name,
                ...key,
                ...(op === "fork" ? { fork_from: "source" } : {}),
              })
            : op === "send" || op === "steer"
              ? client.thread_send({
                  thread,
                  message: "once",
                  ...key,
                  ...(op === "steer" ? { delivery: "steer" } : {}),
                })
              : op === "interrupt"
                ? client.thread_interrupt({ thread })
                : op === "close"
                  ? client.thread_close({ thread })
                  : op === "set_model"
                    ? client.thread_set_model({ thread, model: "new", ...key })
                    : op === "set_reasoning"
                      ? client.thread_set_reasoning({ thread, level: "high", ...key })
                      : client.thread_rename({ thread, name: "after", ...key }));
          if (effect === "unchanged") {
            expect(result).toMatchObject({
              kind: "ok",
              thread,
              ...(op === "close"
                ? { closed: false, reason: "turn_running" }
                : { interrupted: false, turn_id: sent.turn_id }),
            });
            if (cache === "unwritable") expect(result).toHaveProperty("warning");
            else expect(result).not.toHaveProperty("warning");
          } else if (effect === "confirmed") {
            expect(result).toMatchObject({
              kind: "ok",
              ...(op === "send" || op === "steer"
                ? { thread, turn_id: sent.turn_id, delivery: confirmed[op].delivery }
                : confirmed[op]),
            });
            if (cache === "unwritable") expect(result).toHaveProperty("warning");
            else expect(result).not.toHaveProperty("warning");
          } else {
            if (result.kind !== "error") throw new Error("expected a refusal");
            if (effect === "unknown") {
              expect(result.error.details?.["reason"]).toBe("delivery_unknown");
              expect(result.error.next_action).not.toMatch(/new key|new idempotency_key/i);
              if (op === "fork") expect(result.error.next_action).toMatch(/do not fork again/i);
            } else expect(result.error.code).toBe("not_found");
            // An unknown create with no named thread only updates its claim (keys/).
            const writesPointer = !((op === "create" || op === "fork") && effect === "unknown");
            if (cache === "unwritable" && writesPointer)
              expect(result.error.details).toHaveProperty("warning");
          }
        } finally {
          if (existsSync(remotes)) unsealPointers(remotes);
          rig.dispose();
        }
      });
    }
  }
}

// The decision itself, on representative rows: a turn receipt and a thread receipt against each
// later answer, and a failed write once. The SDK rows above prove every op routes through it.
const DECISIONS = [
  ...(["send", "rename"] as const).flatMap((op) =>
    (["different success", "refused", "no reply"] as const).map((later) => ({
      op,
      later,
      cache: undefined,
    })),
  ),
  { op: "send", later: "different success", cache: "write failed" },
] as const;

for (const { op, later, cache } of DECISIONS) {
  test(`${op}: confirmed key, ${later}, ${cache ?? "writable"} returns first receipt`, () => {
    const first = confirmed[op];
    const evidence =
      later === "different success"
        ? {
            value: {
              thread: "another",
              turn_id: "t9999",
              name: "wrong",
              delivery: "uncertain",
            },
          }
        : later === "refused"
          ? { error: { code: "not_found" as const, message: "gone" } }
          : undefined;
    expect(receiptFrom<object>(evidence, cache, { first })).toEqual({
      kind: "ok",
      ...first,
      ...(cache && { warning: cache }),
    });
  });
}

for (const op of ["create", "fork"] as const) {
  for (const cache of ["writable", "unwritable"] as const) {
    test(`${op}: unknown key, pre-refused replay, ${cache} pointer keeps read-first advice`, async () => {
      const rig = makeRig();
      const reach = makeReach(rig, "hc");
      const remote = (body: string) =>
        reach.client({ PATH: reach.scripted("hc", body) }).device("peer");
      const input = {
        harness: "fixture",
        name: "one",
        idempotency_key: "k",
        ...(op === "fork" ? { fork_from: "source" } : {}),
      };
      const remotes = join(rig.base, "state", "remotes");
      try {
        const lost = await remote("exit 255").thread_create(input);
        expect(lost).toMatchObject({
          kind: "error",
          error: { details: { reason: "delivery_unknown" } },
        });
        const refused = {
          kind: "error",
          error: {
            code: "not_found",
            message: "missing",
            next_action: "Retry with a new key.",
            details: { stored: null },
          },
        };
        const replay = await remote(`[ "$1" != machine ] || { echo '{"machines":[]}'; exit 0; }
${cache === "unwritable" ? `chmod 0555 "${remotes}/keys"` : ":"}
printf '%s' '${JSON.stringify(refused)}'`).thread_create(input);
        for (const result of [replay, lost]) {
          if (result.kind !== "error") throw new Error("expected uncertain create");
          expect(result.error.next_action).toMatch(op === "fork" ? /do not fork again/i : /read/i);
          expect(result.error.next_action).not.toMatch(/new key/i);
        }
        if (cache === "unwritable" && replay.kind === "error")
          expect(replay.error.details).toHaveProperty("warning");
      } finally {
        chmodSync(join(remotes, "keys"), 0o755);
        rig.dispose();
      }
    });
  }
}

for (const delivery of ["auto", "follow_up"] as const) {
  test(`${delivery}: a used key returns its first delivery and slot after idle`, async () => {
    const rig = makeRig();
    rig.hold();
    const client = clientFor(rig);
    const held = waitForFile(rig.held, WAIT_MS);
    const { thread } = ok(await client.thread_create({ harness: "echo", prompt: "first" })).thread;
    try {
      expect(await held).toBe(true);
      const params = { thread, message: "once", idempotency_key: "k", delivery };
      const first = ok(await client.thread_send(params));
      expect(first).toMatchObject({ delivery: "follow_up", turn_id: "t0002" });
      rig.release();
      await quiet(client, thread);
      expect(ok(await client.thread_send(params))).toEqual(first);
    } finally {
      rig.release();
      await quiet(client, thread);
      rig.dispose();
    }
  });
}
