import { afterEach, beforeEach, expect, test } from "bun:test";
import type { Harness } from "../sdk.ts";
import { clientFor, ok, quietAll } from "./support/client.ts";
import { makeRig, type Rig } from "./support/rig.ts";

// A thread value is looked up as an alias, then as a name (core/thread-store/target.ts findThread), so the two
// are one namespace: a word a live thread holds either way addresses that thread and no other.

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

const codeOf = (result: { readonly kind: string; readonly error?: { readonly code: string } }) =>
  result.error?.code ?? result.kind;

const idOf = async (thread: string): Promise<string> =>
  ok(await client.thread_read({ thread })).thread.thread;

test("a word one live thread holds as its name or its alias is refused to another as either", async () => {
  const first = ok(await client.thread_create({ harness: "echo", name: "one", alias: "uno" }));
  const second = ok(await client.thread_create({ harness: "echo", name: "two" }));
  const other = second.thread.thread;

  const named = await client.thread_create({ harness: "echo", name: "uno" });
  const renamed = await client.thread_rename({ thread: other, name: "uno" });
  const aliased = await client.thread_create({ harness: "echo", alias: "one" });
  const realiased = await client.thread_rename({ thread: other, alias: "one" });

  expect([named, renamed].map(codeOf)).toEqual(["alias_taken", "alias_taken"]);
  expect([aliased, realiased].map(codeOf)).toEqual(["name_conflict", "name_conflict"]);
  expect([await idOf("uno"), await idOf("one")]).toEqual([
    first.thread.thread,
    first.thread.thread,
  ]);
});

test("a closed thread's name and alias are free again, for a name or for an alias", async () => {
  const first = ok(await client.thread_create({ harness: "echo", name: "one", alias: "uno" }));
  ok(await client.thread_close({ thread: first.thread.thread }));

  const named = await client.thread_create({ harness: "echo", name: "uno" });
  const aliased = await client.thread_create({ harness: "echo", alias: "one" });

  expect([named, aliased].map(codeOf)).toEqual(["ok", "ok"]);
});
