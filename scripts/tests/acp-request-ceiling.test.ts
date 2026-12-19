import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { connect, type Harness } from "../sdk.ts";
import { ok, quietAll, refusal, testEnv, WAIT_MS } from "./support/client.ts";
import { setCeilings } from "./support/ceilings.ts";
import { makeRig, type Rig } from "./support/rig.ts";

// A07's ceiling case through an ACP permission request: on a host whose preset ceiling is
// read-only, a caller's allow of the agent's permission request is refused scope_denied, a decline is
// taken, and the agent reads the option chosen.

const FAKE_ACP = join(import.meta.dir, "support", "fake-acp.ts");

let rig: Rig;
let client: Harness;
beforeEach(() => {
  rig = makeRig();
});
afterEach(async () => {
  await quietAll(client);
  rig.dispose();
});

for (const version of [1, 2] as const)
  test(`an allow above the host's ceiling is scope_denied on ACP v${version}; a decline reaches the agent`, async () => {
    const drivers = join(rig.base, "drivers");
    mkdirSync(drivers, { recursive: true });
    const spec = {
      fap: 1,
      id: "asking",
      label: "Asks",
      wire: "acp",
      command: [FAKE_ACP],
      acp: { versions: [version] },
    };
    writeFileSync(join(drivers, "asking.json"), JSON.stringify(spec));
    const options = [
      { optionId: "yes", name: "Allow once", kind: "allow_once" },
      { optionId: "no", name: "Reject", kind: "reject_once" },
    ];
    const asking = {
      send: {
        id: "p0",
        method: "session/request_permission",
        params: {
          sessionId: "$sessionId",
          toolCall: { toolCallId: "p0", title: "run", kind: "execute" },
          options,
        },
      },
    };
    rig.set(
      "FAKE_ACP",
      JSON.stringify({ caps: version === 2 ? {} : { loadSession: true }, script: [asking] }),
    );
    rig.set("HARNESS_KIT_RECORD", join(rig.base, "facts.ndjson"));
    client = connect({ env: { ...testEnv(rig), OMO_HARNESS_DRIVERS: drivers }, home: rig.base });
    const thread = ok(
      await client.thread_create({ harness: "asking", prompt: "go", requests: "wait" }),
    ).thread.thread;
    let request_id = "";
    for await (const event of client.events({ thread, replay: true, vocabulary: 2 })) {
      if (event.kind === "request") {
        request_id = JSON.stringify(event).match(/"request_id":"([^"]+)"/)?.[1] ?? "";
        break;
      }
    }
    setCeilings(rig.base, JSON.stringify({ preset_ceiling: "read-only" }));
    const allow = await client.request_answer({ thread, request_id, option_id: "yes" });
    const decline = await client.request_answer({ thread, request_id, option_id: "no" });
    const turn = ok(await client.thread_read({ thread, wait_ms: WAIT_MS })).turn;
    const replies = (await Bun.file(join(rig.base, "facts.ndjson")).text())
      .split("\n")
      .filter((line) => line.includes('\\"id\\":\\"p0\\"') && line.includes("optionId"));
    expect({
      allow: refusal(allow).code,
      decline: decline.kind,
      ended: turn?.status,
      read: replies.some((line) => line.includes('\\"optionId\\":\\"no\\"')),
    }).toEqual({ allow: "scope_denied", decline: "ok", ended: "success", read: true });
  });
