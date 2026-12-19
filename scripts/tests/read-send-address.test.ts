import { expect, test } from "bun:test";
import { join } from "node:path";
import { connect } from "../sdk.ts";
import { isRecord } from "../src/core/files.ts";
import { makeReach } from "./support/reach.ts";
import { makeRig } from "./support/rig.ts";
import { ok, quiet, WAIT_MS } from "./support/client.ts";
import { FAKE_OMO, DEVICE } from "./support/omo-relay.ts";
import { toolsWith } from "./support/thread-tools.ts";
const addressOf = (answer: unknown): string => {
  const address = isRecord(answer) ? answer["address"] : undefined;
  expect(address).toBeString();
  if (typeof address !== "string") throw new Error("no reusable address");
  return address;
};
const roster = JSON.stringify({
  machines: [{ name: "coord[CLI]", host: "coordinator", state: "connected" }],
});
for (const harness of ["echo", "omo"])
  test(`${harness}: read and keyed send echo the whole fleet address, not the hc spelling`, async () => {
    const rig = makeRig();
    const reach = makeReach(rig, "hc");
    const PATH = reach.program("omo", `exec '${FAKE_OMO}' "$@"`);
    const common = {
      PATH,
      OMO_HARNESS_RELAY_POLL_MS: "0",
      FAKE_REMOTE_MACHINE: "coordinator",
      FAKE_HC_MACHINES: roster,
    };
    const client = reach.client({ ...common, OMO_HARNESS_MACHINE: "reader" });
    const coord = reach.owner({ ...common, OMO_HARNESS_MACHINE: "coordinator" });
    let thread: string | undefined;
    try {
      const place = harness === "echo" ? coord : coord.device(DEVICE);
      thread = ok(await place.thread_create({ harness, name: "repeatable", prompt: "first" }))
        .thread.thread;
      await quiet(coord, thread);
      const snapshot = ok(await client.fleet({ machines: ["coordinator"] }));
      const id = snapshot.nodes.find((row) => row.thread === thread)?.id;
      if (!id) throw new Error("no fleet id");
      const read = ok(await client.thread_read({ thread: id }));
      const address = addressOf(read);
      expect(address).toBe(id);
      const input = { thread: address, message: "second", idempotency_key: "one" };
      const sent = ok(await client.thread_send(input));
      const next = addressOf(sent);
      expect(next).toBe(id);
      expect(sent).toMatchObject({ thread, device: "coord[CLI]", turn_id: "t0002" });
      expect(await client.thread_send({ ...input, thread: next })).toMatchObject({
        kind: "ok",
        address: id,
        turn_id: "t0002",
      });
      expect(await client.thread_read({ thread: next, wait_ms: WAIT_MS })).toMatchObject({
        kind: "ok",
        address: id,
        thread: { thread, turns: 2 },
      });
      const local = ok(await coord.thread_read({ thread: "repeatable" }));
      expect(addressOf(local)).toBe(id);
    } finally {
      rig.release();
      if (thread) await quiet(coord, thread);
      rig.dispose();
    }
  }, 60000);
test("a bound tools read and send expose their stable address separately from their existing fields", async () => {
  const rig = makeRig();
  try {
    const reach = makeReach(rig, "hc");
    const PATH = reach.program("omo", `echo '[{"id":"${DEVICE}","name":"worker","online":true}]'`);
    const whole = Bun.randomUUIDv7(),
      target = `${DEVICE}/${whole}`;
    const seen: unknown[] = [];
    const client = connect({
      env: { ...reach.env, PATH },
      home: rig.base,
      state_dir: join(rig.base, "reader"),
      tools: {
        ...toolsWith([]),
        callById: async (args) => {
          seen.push([args["op"], args["device"], args["thread"]]);
          return {
            details: {
              result: {
                kind: "ok",
                thread: whole,
                device: DEVICE,
                items: [],
                turn_id: "t0001",
                delivery: "started",
              },
            },
          };
        },
      },
    });
    const read = ok(await client.thread_read({ thread: target }));
    const send = ok(await client.thread_send({ thread: addressOf(read), message: "once" }));
    expect(addressOf(send)).toBe(target);
    expect(send).toMatchObject({ thread: whole, device: DEVICE, monitor: { target } });
    expect(await client.thread_read({ thread: addressOf(send) })).toMatchObject({
      kind: "ok",
      address: target,
      thread: whole,
      device: DEVICE,
    });
    expect(seen).toEqual(
      ["thread_read", "thread_send", "thread_read"].map((op) => [op, DEVICE, whole]),
    );
  } finally {
    rig.dispose();
  }
});
