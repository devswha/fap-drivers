import { afterEach, beforeEach, expect, test } from "bun:test";
import type { Harness } from "../sdk.ts";
import { clientFor, ok, quietAll } from "./support/client.ts";
import { makeRig, type Rig } from "./support/rig.ts";

// A structural copy of the thread port the omo relay helpers take (the relay SDK's sdk/ports.ts). The
// assignment below is the check: it fails to type-check when the adapter drifts from it.
type PortError = {
  readonly code: string;
  readonly message: string;
  readonly next_action: string;
  readonly uncertain?: boolean;
};
type PortAnswer<Value> =
  | ({ readonly kind: "ok" } & Value)
  | { readonly kind: "error"; readonly error: PortError };
type ThreadRow = { readonly thread: string; readonly name: string; readonly machine?: string };
type ThreadPort = {
  list(options?: {
    readonly all_scope?: boolean;
    readonly state?: readonly ("running" | "idle" | "inactive" | "archived")[];
  }): Promise<PortAnswer<{ readonly threads: readonly ThreadRow[] }>>;
  read(
    thread: string,
    options?: {
      readonly wait_ms?: number;
      readonly max_bytes?: number;
      readonly all_scope?: boolean;
    },
  ): Promise<PortAnswer<{ readonly thread: string; readonly items: readonly unknown[] }>>;
  send(
    thread: string,
    message: string,
    options?: { readonly delivery?: "auto" | "steer" | "follow_up"; readonly all_scope?: boolean },
  ): Promise<PortAnswer<{ readonly thread: string }>>;
};

let rig: Rig;
let client: Harness;
let port: ThreadPort;

beforeEach(() => {
  rig = makeRig();
  client = clientFor(rig);
  port = client.threadPort();
});

afterEach(async () => {
  await quietAll(client);
  rig.dispose();
});

test("a send and a read through the port round-trip on a harness thread", async () => {
  ok(await client.thread_create({ harness: "echo", name: "ported" }));

  const sent = await port.send("ported", "over the port");
  const read = await port.read("ported", { wait_ms: 15_000 });

  expect(sent).toEqual({ kind: "ok", thread: "ported" });
  expect(read).toMatchObject({
    kind: "ok",
    thread: "ported",
    items: [
      { role: "user", content: "over the port" },
      { role: "assistant", content: "echo: over the port" },
    ],
  });
});

test("the port lists rows of thread and name, and reads inactive as idle", async () => {
  const { thread } = ok(await client.thread_create({ harness: "echo", name: "listed" })).thread;

  const listed = await port.list({ state: ["inactive"] });

  expect(listed).toEqual({ kind: "ok", threads: [{ thread, name: "listed" }] });
});

test("a send to an unknown thread is an error with a string next_action", async () => {
  const sent = await port.send("no-such-thread", "hello");

  expect(sent).toMatchObject({ kind: "error", error: { code: "not_found" } });
  expect(sent.kind === "error" ? typeof sent.error.next_action : "").toBe("string");
});
