import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { connect, type Harness } from "../sdk.ts";
import { isRecord, type Json } from "../src/core/files.ts";
import type { Resolved } from "../src/core/requests.ts";
import { RUN_MAX } from "../src/faces/acp/shown.ts";
import { askPermission } from "../src/wire/acp/permission.ts";
import { THREAD } from "./support/acp-engine.ts";
import { openEditor, updatesOf, type Editor } from "./support/acp-editor.ts";
import { quietAll, testEnv } from "./support/client.ts";
import { makeRig, type Rig } from "./support/rig.ts";

// #239: An ACP request too large to show (e.g. a file write over RUN_MAX) is declined with a
// named reason forwarded via _meta["omo-harness/reason"] to the agent and a sanitized
// session/update notice to the editor — with nothing runnable exposed.

let rig: Rig;
let client: Harness;
let editor: Editor | undefined;

beforeEach(() => {
  rig = makeRig();
});

afterEach(async () => {
  if (editor !== undefined) await editor.disconnect();
  editor = undefined;
  await quietAll(client);
  rig.dispose();
});

const SENTINEL = "SENTINEL_UNSEEN_WRITE_PAYLOAD";

const writeOversizedAcpDriver = (
  base: string,
  dir: string,
  id: string,
  version: 1 | 2,
  replyLog: string,
): void => {
  mkdirSync(dir, { recursive: true });
  const agentPath = join(base, `${id}-agent.ts`);
  const payload = `${SENTINEL}_${"w".repeat(RUN_MAX)}`;
  writeFileSync(
    agentPath,
    `#!/usr/bin/env bun
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (msg: object) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\\n");
let permId = 0;
let pendingPrompt: unknown;
for await (const line of rl) {
  if (!line.trim()) continue;
  const req = JSON.parse(line);
  if (req.method === "initialize") {
    send({
      id: req.id,
      result: {
        protocolVersion: ${version},
        ${version === 2 ? 'info: { name: "over-agent", version: "1" },' : 'agentInfo: { name: "over-agent", version: "1" },'}
        agentCapabilities: {},
      },
    });
  } else if (req.method === "session/new") {
    send({ id: req.id, result: { sessionId: "s-over-1" } });
  } else if (req.method === "session/prompt") {
    pendingPrompt = req.id;
    permId = 99;
    if (${version} === 2) {
      send({ id: req.id, result: { messageId: "m-over-1" } });
      send({
        method: "session/update",
        params: { sessionId: "s-over-1", update: { sessionUpdate: "state_update", state: "running" } },
      });
    }
    const toolCall = {
      toolCallId: "tc-over-1",
      title: "Write large config\\u001b[2J",
      kind: "edit",
      rawInput: { path: "/tmp/big.txt", content: ${JSON.stringify(payload)} },
    };
    const baseParams = {
      sessionId: "s-over-1",
      options: [
        { optionId: "allow_once", name: "Allow", kind: "allow_once" },
        { optionId: "reject_once", name: "Decline", kind: "reject_once" },
      ],
    };
    send({
      id: permId,
      method: "session/request_permission",
      params: ${
        version === 2
          ? `{ ...baseParams, title: "Write large config\\u001b[2J", subject: { type: "tool_call", toolCall } }`
          : `{ ...baseParams, toolCall }`
      },
    });
  } else if (req.id === permId) {
    writeFileSync(${JSON.stringify(replyLog)}, JSON.stringify(req.result ?? req.error ?? null));
    if (${version} === 2) {
      send({
        method: "session/update",
        params: {
          sessionId: "s-over-1",
          update: { sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" },
        },
      });
    } else {
      send({ id: pendingPrompt, result: { stopReason: "end_turn" } });
    }
  }
}
`,
    { mode: 0o755 },
  );
  writeFileSync(
    join(dir, `${id}.json`),
    JSON.stringify({
      fap: 1,
      id,
      label: "Oversized ACP",
      wire: "acp",
      command: [agentPath],
      acp: { versions: [version], presets: { auto: {}, "full-access": {} } },
    }),
  );
};

for (const version of [1, 2] as const) {
  test(`v${version}: oversized file write over RUN_MAX declines with named _meta reason and editor notice`, async () => {
    const replyLog = join(rig.base, `agent-reply-v${version}.json`);
    const drivers = join(rig.base, `drivers-over-v${version}`);
    writeOversizedAcpDriver(rig.base, drivers, `acp-over-v${version}`, version, replyLog);
    client = connect({
      env: { ...testEnv(rig), OMO_HARNESS_DRIVERS: drivers },
      home: rig.base,
    });
    editor = openEditor(client, { harness: `acp-over-v${version}`, preset: "auto" });

    await editor.connection.request(
      "initialize",
      version === 2
        ? { protocolVersion: 2, info: { name: "e", version: "1" }, capabilities: {} }
        : { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: "e", version: "1" } },
    );
    const made = await editor.connection.request("session/new", { cwd: rig.base, mcpServers: [] });
    const session = String(made["sessionId"]);
    const replied = await editor.connection.request("session/prompt", {
      sessionId: session,
      prompt: [{ type: "text", text: "write big file" }],
    });
    if (version === 2) {
      const ended = await editor.until(
        (u) => u["sessionUpdate"] === "state_update" && u["state"] === "idle",
      );
      expect(ended).toMatchObject({ state: "idle", stopReason: "end_turn" });
    } else {
      expect(replied).toEqual({ stopReason: "end_turn" });
    }

    // Editor never received session/request_permission or the runnable payload.
    expect(editor.asked).toEqual([]);
    const updates = updatesOf(editor, session);
    const notices = updates.filter((u) => u["sessionUpdate"] === "notice");
    expect(notices).toEqual([
      expect.objectContaining({
        sessionUpdate: "notice",
        severity: "warning",
        title: "Declined request: Write large config",
        description: expect.stringContaining("RUN_MAX"),
      }),
    ]);
    expect(JSON.stringify(updates)).not.toContain(SENTINEL);
    expect(JSON.stringify(notices)).not.toContain("\u001b");

    // Agent received the reject option with _meta["omo-harness/reason"] naming the bound.
    const agentGot: unknown = JSON.parse(readFileSync(replyLog, "utf8"));
    expect(agentGot).toMatchObject({
      outcome: {
        outcome: "selected",
        optionId: "reject_once",
        ["_meta"]: { "omo-harness/reason": expect.stringContaining("RUN_MAX") },
      },
    });
  });
}

test("wire askPermission forwards comment as _meta['omo-harness/reason'] only when present", async () => {
  const mkIo = (answer: unknown) => ({
    thread: THREAD,
    raise: () => Promise.resolve({ outcome: "answered" as const, answer }),
    tell: () => {},
  });
  const baseParams: Json = {
    title: "Run",
    options: [
      { optionId: "yes", name: "Allow", kind: "allow_once" },
      { optionId: "no", name: "Decline", kind: "reject_once" },
    ],
    subject: { type: "tool_call", toolCall: { toolCallId: "c1", title: "Write" } },
  };
  const withdrawn = new Promise<Resolved>(() => {});

  const withReason = await askPermission(
    mkIo({ option_id: "no", comment: "too large to show" }),
    baseParams,
    withdrawn,
  );
  expect(withReason).toEqual({
    outcome: {
      outcome: "selected",
      optionId: "no",
      ["_meta"]: { "omo-harness/reason": "too large to show" },
    },
  });

  const cancelledWithReason = await askPermission(
    mkIo({ answer: { outcome: "cancelled" }, comment: "too deep to show" }),
    baseParams,
    withdrawn,
  );
  expect(cancelledWithReason).toEqual({
    outcome: { outcome: "cancelled" },
    ["_meta"]: { "omo-harness/reason": "too deep to show" },
  });

  const plain = await askPermission(mkIo({ option_id: "no" }), baseParams, withdrawn);
  expect(plain).toEqual({ outcome: { outcome: "selected", optionId: "no" } });
  expect(isRecord(plain) ? plain["_meta"] : undefined).toBeUndefined();
});
