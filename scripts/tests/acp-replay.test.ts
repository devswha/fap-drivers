import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { connect } from "../sdk.ts";
import { parseSpec } from "../src/driver-kit/fap-spec.ts";
import { ok, quietAll, testEnv, WAIT_MS } from "./support/client.ts";
import { makeRig, type Rig } from "./support/rig.ts";

// Two CLIs with a native ACP mode, recorded for PR sisyphuslabs/omo-harness-skill#39, played back through the generic wire: each
// turn ends as the agent ended it, with its answer, its tool call, its context usage and the
// token usage its prompt reply carries, though the stable schema leaves that field out.

const REPLAY = join(import.meta.dir, "support", "replay-acp.ts");
const WIRE = join(import.meta.dir, "fixtures", "wire");

let rig: Rig;
beforeEach(() => {
  rig = makeRig();
});
afterEach(() => {
  rig.dispose();
});

for (const recording of ["gemini-acp-turn", "opencode-acp-turn"] as const)
  test(`the ${recording} recording plays through the generic ACP wire`, async () => {
    const drivers = join(rig.base, "drivers");
    mkdirSync(drivers, { recursive: true });
    chmodSync(REPLAY, 0o755);
    const spec = {
      fap: 1,
      id: "recorded",
      label: "A recorded ACP agent",
      wire: "acp",
      command: [REPLAY],
    };
    writeFileSync(join(drivers, "recorded.json"), JSON.stringify(spec));
    // A probe never sees values handed to a client, so the recording is this process's setting.
    rig.set("REPLAY_ACP", join(WIRE, `${recording}.ndjson`));
    const client = connect({
      env: { ...testEnv(rig), FAP_DRIVERS_PATH: drivers },
      home: rig.base,
    });
    try {
      const made = ok(await client.thread_create({ harness: "recorded", prompt: "go" }));
      const read = ok(await client.thread_read({ thread: made.thread.thread, wait_ms: WAIT_MS }));
      const kinds = new Set<string>();
      for await (const event of client.events({
        thread: made.thread.thread,
        replay: true,
        until_idle: true,
        vocabulary: 2,
      }))
        kinds.add(event.kind);
      expect({
        status: read.turn?.status,
        response: read.turn?.response?.trim(),
        input_tokens: read.turn?.usage?.input_tokens !== undefined,
        kinds: ["message_chunk", "tool_call", "usage", "state"].filter((kind) => kinds.has(kind)),
      }).toEqual({
        status: "success",
        response: "DONE",
        input_tokens: true,
        kinds: ["message_chunk", "tool_call", "usage", "state"],
      });
    } finally {
      await quietAll(client);
    }
  });

// Claude Code through claude-agent-acp 0.113.0, recorded live on each ACP version (four turns, a
// runner each; sanitized as dev/acp-record.ts writes). Its first turn plays back on the built-in
// claude-acp spec under accept-edits: the edit's tool calls, the answer, and the cost the agent
// reported, the session's whole total for a new session. The v1 recording leaves out the probes
// harnesses() ran beside the session, whose frames the recorder interleaved into the same file.
const CLAUDE = parseSpec(
  readFileSync(join(import.meta.dir, "..", "src", "drivers", "claude-acp.json"), "utf8"),
);

for (const [version, cost] of [
  [1, 0.1614674],
  [2, 0.1610874],
] as const)
  test(`the acp-claude-v${version} recording plays its first turn through the generic wire`, async () => {
    const drivers = join(rig.base, "drivers");
    mkdirSync(drivers, { recursive: true });
    chmodSync(REPLAY, 0o755);
    if ("reason" in CLAUDE) throw new Error(CLAUDE.reason);
    const spec = { ...CLAUDE, id: "recorded-claude", command: [REPLAY] };
    writeFileSync(join(drivers, "recorded-claude.json"), JSON.stringify(spec));
    rig.set("REPLAY_ACP", join(WIRE, `acp-claude-v${version}.ndjson`));
    const client = connect({
      env: { ...testEnv(rig), FAP_DRIVERS_PATH: drivers },
      home: rig.base,
    });
    try {
      const made = ok(
        await client.thread_create({
          harness: "recorded-claude",
          surface: `acp-v${version}`,
          permission_preset: "accept-edits",
          prompt: "go",
        }),
      );
      const read = ok(await client.thread_read({ thread: made.thread.thread, wait_ms: WAIT_MS }));
      const kinds = new Set<string>();
      for await (const event of client.events({
        thread: made.thread.thread,
        replay: true,
        until_idle: true,
        vocabulary: 2,
      }))
        kinds.add(event.kind);
      const turn = read.turn;
      expect(turn !== undefined && "cost_usd" in turn ? turn.cost_usd : undefined).toBeCloseTo(
        cost,
        10,
      );
      expect({
        status: turn?.status,
        done: turn?.response?.startsWith("DONE"),
        kinds: ["message_chunk", "tool_call", "usage"].filter((kind) => kinds.has(kind)),
      }).toEqual({
        status: "success",
        done: true,
        kinds: ["message_chunk", "tool_call", "usage"],
      });
    } finally {
      await quietAll(client);
    }
  });

// codex-acp 2.13.0 recorded through this host (#15): its session/new lists the modes the example
// spec maps, and a plain turn ends with its answer and its usage.
test("the codex-acp-turn recording plays through the generic ACP wire", async () => {
  const drivers = join(rig.base, "drivers");
  mkdirSync(drivers, { recursive: true });
  chmodSync(REPLAY, 0o755);
  const spec = {
    fap: 1,
    id: "recorded",
    label: "A recorded ACP agent",
    wire: "acp",
    command: [REPLAY],
  };
  writeFileSync(join(drivers, "recorded.json"), JSON.stringify(spec));
  rig.set("REPLAY_ACP", join(WIRE, "codex-acp-turn.ndjson"));
  const client = connect({
    env: { ...testEnv(rig), FAP_DRIVERS_PATH: drivers },
    home: rig.base,
  });
  try {
    const made = ok(await client.thread_create({ harness: "recorded", prompt: "go" }));
    const read = ok(await client.thread_read({ thread: made.thread.thread, wait_ms: WAIT_MS }));
    expect({ status: read.turn?.status, response: read.turn?.response?.trim() }).toEqual({
      status: "success",
      response: "pong",
    });
    const session = readFileSync(join(WIRE, "codex-acp-turn.ndjson"), "utf8");
    for (const mode of ["read-only", "workspace-write", "agent", "agent-full-access"])
      expect(session).toContain(`"id":"${mode}"`);
  } finally {
    await quietAll(client);
  }
});
