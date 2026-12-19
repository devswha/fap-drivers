import { expect, test } from "bun:test";
import { chmodSync } from "node:fs";
import { join } from "node:path";
import { connect } from "../sdk.ts";
import { holders } from "../src/core/process/writer-ledger.ts";
import { otherWriters } from "../src/core/process/writers.ts";
import { loadPointers, pointerDir } from "../src/device/pointers.ts";
import type { ToolCall } from "../src/device/tools-port.ts";
import { ok, testEnv } from "./support/client.ts";
import { sealPointers, unsealPointers } from "./support/pointer-seal.ts";
import { makeRig } from "./support/rig.ts";
import { toolsWith } from "./support/thread-tools.ts";

// The receiver confirmed the send, then the whole local state became read-only: the writer
// ledger cannot even open its journal to let go of the call's leases. The confirmed receipt is
// still the answer, with the failure as its warning, and once storage is writable again the
// leases this process could not release are recovered, not left to hold the caller from idle.
test("a confirmed send answers its receipt when its leases cannot be released, and they recover", async () => {
  const rig = makeRig();
  const state = join(rig.base, "state");
  const remotes = join(state, "remotes");
  const base = toolsWith([]);
  const tools = {
    ...base,
    thread_send: (async (args) => {
      const answer = await base.thread_send(args);
      sealPointers(remotes);
      chmodSync(state, 0o555);
      return answer;
    }) satisfies ToolCall,
  };
  const client = connect({ env: testEnv(rig), home: rig.base, tools });
  try {
    ok(await client.thread_create({ harness: "omo", name: "one" }));
    const pointer = (await loadPointers(state))[0]?.id ?? "";

    const sent = await client.thread_send({ thread: "one", message: "once" });

    chmodSync(state, 0o755);
    unsealPointers(remotes);
    expect(sent).toMatchObject({ kind: "ok", warning: expect.any(String), turn_id: "3" });
    const caller = join(state, "admission", "caller");
    expect([await otherWriters(caller), await otherWriters(pointerDir(state, pointer))]).toEqual([
      false,
      false,
    ]);
    expect([holders(caller), holders(pointerDir(state, pointer))]).toEqual([[], []]);
  } finally {
    chmodSync(state, 0o755);
    unsealPointers(remotes);
    rig.dispose();
  }
});
