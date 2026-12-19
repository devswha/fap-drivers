import { afterEach, beforeEach, expect, test } from "bun:test";
import type { Harness } from "../sdk.ts";
import { clientFor, ok, quiet, quietAll } from "./support/client.ts";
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

test("a key reused with other arguments is idempotency_conflict with reason arguments_differ", async () => {
  const { thread } = ok(await client.thread_create({ harness: "echo" })).thread;
  ok(await client.thread_send({ thread, message: "one", idempotency_key: "k" }));
  await quiet(client, thread);

  const other = await client.thread_send({ thread, message: "two", idempotency_key: "k" });

  expect(other).toMatchObject({
    kind: "error",
    error: { code: "idempotency_conflict", details: { reason: "arguments_differ" } },
  });
});
