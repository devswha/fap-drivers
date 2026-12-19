import { expect, test } from "bun:test";
import { basename, join } from "node:path";
import { pollThread } from "../src/core/calls/follow.ts";
import { clientFor, ok, quiet } from "./support/client.ts";
import { gateCall } from "./support/call-gate.ts";
import { makeRig } from "./support/rig.ts";

test("rename selecting a target is visible before writer admission", async () => {
  const rig = makeRig({ detect: true });
  const client = clientFor(rig);
  const dir = await rig.thread({ mode: "print" });
  try {
    const rename = await gateCall(
      rig,
      "process/writers.ts:admit",
      "thread_rename",
      { thread: "echo", name: "changed" },
      { PAUSE_MATCH: dir },
    );
    const seen = await pollThread(client.settings, { thread: basename(dir), until_idle: true }, 0);
    expect((await rename.release()).out).toContain('"kind":"ok"');
    expect(seen.events.map((e) => e.kind)).not.toContain("idle");
  } finally {
    rig.dispose();
  }
});

test("an admitted sender follows its thread when another takes its name", async () => {
  const rig = makeRig({ detect: true });
  const client = clientFor(rig);
  const a = ok(await client.thread_create({ harness: "echo", name: "one" })).thread.thread;
  const b = ok(await client.thread_create({ harness: "echo", name: "two" })).thread.thread;
  try {
    const send = await gateCall(
      rig,
      "process/writers.ts:admit",
      "thread_send",
      { thread: "one", message: "first only" },
      { PAUSE_AFTER: "1", PAUSE_MATCH: join("threads", a) },
    );
    ok(await client.thread_rename({ thread: a, name: "three" }));
    ok(await client.thread_rename({ thread: b, name: "one" }));
    expect((await quiet(client, b)).at(-1)).toBe("idle");
    const result = await send.release();
    await Promise.all([quiet(client, a), quiet(client, b)]);
    expect(result.out).toContain(a);
    expect(ok(await client.thread_read({ thread: b })).turn).toBeUndefined();
  } finally {
    rig.dispose();
  }
}, 30_000);
