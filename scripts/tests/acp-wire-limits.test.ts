import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { connect } from "../sdk.ts";
import type { ThreadContext } from "../src/driver-kit/contract.ts";
import type { Frame } from "../src/driver-kit/specs.ts";
import { acpWire, type AcpTurn } from "../src/wire/acp/spec.ts";
import { newFold } from "../src/wire/acp/updates.ts";
import { ok, quietAll, testEnv, WAIT_MS } from "./support/client.ts";
import { makeRig, type Rig } from "./support/rig.ts";

// What the v1 wire does where an agent misbehaves or a caller sends more than text: a close the
// agent never answers holds nothing up, a steer carries its blocks, and a request of the host's
// still waiting when the child closes is withdrawn with $/cancel_request (A13).

const FAKE_ACP = join(import.meta.dir, "support", "fake-acp.ts");

let rig: Rig;
beforeEach(() => {
  rig = makeRig();
});
afterEach(() => {
  rig.dispose();
});

test("an agent that never answers session/close does not hold the thread's next turn", async () => {
  const drivers = join(rig.base, "drivers");
  mkdirSync(drivers, { recursive: true });
  const spec = {
    fap: 1,
    id: "silent-close",
    label: "Never closes",
    wire: "acp",
    command: [FAKE_ACP],
  };
  writeFileSync(join(drivers, "silent-close.json"), JSON.stringify(spec));
  rig.set(
    "FAKE_ACP",
    JSON.stringify({
      caps: { loadSession: true, sessionCapabilities: { resume: {}, close: {} } },
      ignore_close: true,
    }),
  );
  const client = connect({
    env: { ...testEnv(rig), FAP_DRIVERS_PATH: drivers },
    home: rig.base,
  });
  try {
    const thread = ok(await client.thread_create({ harness: "silent-close", prompt: "one" })).thread
      .thread;
    expect(ok(await client.thread_read({ thread, wait_ms: WAIT_MS })).turn?.status).toBe("success");
    ok(await client.thread_send({ thread, message: "two" }));
    const second = ok(await client.thread_read({ thread, wait_ms: WAIT_MS }));
    expect({ turn: second.turn?.turn_id, status: second.turn?.status }).toEqual({
      turn: "t0002",
      status: "success",
    });
  } finally {
    await quietAll(client);
  }
  // The close waits CLOSING_MS for the agent before its child is stopped.
}, 30_000);

const launch = () => ({ argv: [], env: {} });
const session = {
  id: "s1",
  granted: { close: true },
  steering: true,
  preset: "full-access" as const,
  options: { current: [] },
  told: { done: true },
  refused: [],
  cost: { usd: undefined },
};
const state: AcpTurn = { id: "p1", version: "v1", session, fold: newFold("t0001"), text: "" };

test("a steer carries its content blocks in ACP's names", () => {
  const image = { type: "image", data: "aGk=", mime_type: "image/png" };
  const steer = acpWire("v1", {}, launch).steer?.(
    { id: "s", text: "look", content: [{ type: "text", text: "look" }, image] },
    state,
  );
  expect(steer?.send["params"]).toMatchObject({
    prompt: [
      { type: "text", text: "look" },
      { type: "image", data: "aGk=", mimeType: "image/png" },
    ],
  });
});

test.each([
  ["v1", { protocolVersion: 1, agentCapabilities: {} }],
  ["v2", { protocolVersion: 2, capabilities: {} }],
] as const)(
  "on %s a request of the host's still waiting when the child closes is withdrawn",
  async (version, answer) => {
    const wire = acpWire(version, {}, launch);
    const sent: Frame[] = [];
    const asked: string[] = [];
    const initialize = { id: "r", result: answer };
    const thread: ThreadContext = {
      thread: "t",
      binary: "agent",
      cwd: "/w",
      model: "default",
      preset: "full-access",
      add_dirs: [],
      extra_args: [],
      env: {},
      hide: [],
    };
    // An agent that never answers session/new: the open waits, and the close overtakes it once the
    // request is out (the open first reads the thread's folders).
    let out = () => undefined as void;
    const requested = new Promise<void>((resolve) => {
      out = resolve;
    });
    void wire.opened?.(
      (make) => {
        asked.push(String(make("held-1").send["method"]));
        out();
        return new Promise<Frame>(() => undefined);
      },
      thread,
      () => undefined,
      undefined,
      initialize,
    );
    await requested;
    await wire.closing?.(
      () => Promise.resolve({}),
      (frame) => sent.push(frame),
      undefined,
    );
    expect({ asked, sent }).toEqual({
      asked: ["session/new"],
      sent: [{ jsonrpc: "2.0", method: "$/cancel_request", params: { requestId: "held-1" } }],
    });
  },
);
