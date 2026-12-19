import { expect, test } from "bun:test";
import { join } from "node:path";
import { makeReach } from "./support/reach.ts";
import { makeRig } from "./support/rig.ts";
const device = "00000000000040008000000000000002",
  thread = "01a21400-0000-7000-8000-0000000000a1";
test("a CLI-only relay without a pointer never substitutes a session interrupt for a named turn", async () => {
  const rig = makeRig();
  try {
    const reach = makeReach(rig, "hc");
    const verbs = join(rig.base, "thread-commands");
    const PATH = reach.program(
      "omo",
      `if [ "$1 $2" = 'remote devices' ]; then echo '[{"id":"${device}","name":"station","online":true}]'; else echo "$*" >> '${verbs}'; echo '{"kind":"ok","interrupted":true}'; fi`,
    );
    const client = reach.client({ PATH });
    const target = `${device}/${thread}`;
    const named = await client.thread_interrupt({ thread: target, turn_id: "t0007" });
    const session = await client.thread_interrupt({ thread: target });
    // The roster may ask omo its version to find its SDKs; no interrupt verb is ever invoked.
    const invoked = (await Bun.file(verbs).exists()) ? await Bun.file(verbs).text() : "";
    expect(invoked).not.toContain("interrupt");
    expect(named).toMatchObject({
      kind: "error",
      error: { code: "unsupported", details: { reason: "session_only" } },
    });
    expect(session).toMatchObject({
      kind: "error",
      error: { code: "unsupported", details: { reason: "identity_unbound" } },
    });
  } finally {
    rig.dispose();
  }
});
