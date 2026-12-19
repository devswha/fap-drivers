import { expect, test } from "bun:test";
import type { ThreadContext } from "../src/driver-kit/contract.ts";
import type { Ask, Frame } from "../src/driver-kit/specs.ts";
import type { AcpVersion } from "../src/wire/acp/capabilities.ts";
import { readInitialize } from "../src/wire/acp/negotiate.ts";
import { openSession } from "../src/wire/acp/session.ts";

// A config value goes in each version's own shape: v2 names a select value `type: "id"`, which v1
// leaves out (its default), and both name a boolean `type: "boolean"`. claude-agent-acp's v2
// refuses an untyped value with -32602, so a v2 preset could never be set.

const thread: ThreadContext = {
  thread: "t",
  binary: "agent",
  cwd: "/work",
  model: "default",
  preset: "accept-edits",
  add_dirs: [],
  extra_args: [],
  env: {},
  hide: [],
};

const configured = async (
  version: AcpVersion,
  config: Readonly<Record<string, string | boolean>>,
) => {
  const sent: Frame[] = [];
  const ask: Ask = (make) => {
    const { send } = make(`h${sent.length}`);
    sent.push(send);
    const result = send["method"] === "session/new" ? { sessionId: "s1" } : {};
    return Promise.resolve({ jsonrpc: "2.0", id: send["id"], result });
  };
  const initialized = readInitialize(
    version === "v2"
      ? { protocolVersion: 2, capabilities: {} }
      : { protocolVersion: 1, agentCapabilities: {} },
  );
  await openSession(ask, thread, initialized, { config }, version);
  return sent
    .filter((frame) => frame["method"] === "session/set_config_option")
    .map((frame) => frame["params"]);
};

test("on v2 a select value is sent typed id, and a boolean typed boolean", async () => {
  expect(await configured("v2", { mode: "acceptEdits", fast: true })).toEqual([
    { sessionId: "s1", configId: "mode", type: "id", value: "acceptEdits" },
    { sessionId: "s1", configId: "fast", type: "boolean", value: true },
  ]);
});

test("on v1 a select value goes untyped, as v1 defaults it, and a boolean typed boolean", async () => {
  expect(await configured("v1", { mode: "acceptEdits", fast: true })).toEqual([
    { sessionId: "s1", configId: "mode", value: "acceptEdits" },
    { sessionId: "s1", configId: "fast", type: "boolean", value: true },
  ]);
});
