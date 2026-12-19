import { afterEach, beforeEach, expect, test } from "bun:test";
import type { Harness } from "../sdk.ts";
import { clientFor, ok, quietAll } from "./support/client.ts";
import { makeRig, type Rig } from "./support/rig.ts";

let rig: Rig;
let client: Harness;

beforeEach(() => {
  rig = makeRig();
  client = clientFor(rig);
});

afterEach(async () => {
  await quietAll(client);
  rig.dispose();
});

test("a set_reasoning repeated with its key answers the first, and other arguments under it conflict", async () => {
  const { thread } = ok(await client.thread_create({ harness: "echo" })).thread;

  const first = ok(
    await client.thread_set_reasoning({ thread, level: "high", idempotency_key: "k" }),
  );
  ok(await client.thread_set_reasoning({ thread, level: "low" }));
  const repeated = ok(
    await client.thread_set_reasoning({ thread, level: "high", idempotency_key: "k" }),
  );
  const other = await client.thread_set_reasoning({ thread, level: "low", idempotency_key: "k" });

  expect(repeated.thread).toEqual(first.thread);
  expect(other).toMatchObject({ kind: "error", error: { code: "idempotency_conflict" } });
  expect(ok(await client.thread_read({ thread })).thread.reasoning).toBe("low");
});
