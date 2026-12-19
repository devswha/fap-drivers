import { isRecord } from "../core/disk/files.ts";
import { CALL_CHECKS, CALL_CLAUSES, forkPart } from "./acp-calls.ts";
import { clientPart } from "./acp-client.ts";
import { prompt } from "./acp-prompt.ts";
import type { Bench } from "./bench.ts";
import {
  acpBench,
  calls,
  onV2,
  parts,
  resumable,
  sentFrames,
  surfaceOf,
  surfaceRow,
} from "./acp-kit.ts";
import { declared, gated } from "./acp-capabilities.ts";
import { cancel } from "./acp-cancel.ts";
import { mcp } from "./acp-mcp.ts";
import { ACP_HOST_CHECKS } from "./acp-host.ts";
import { ACP_REQUEST_CHECKS } from "./acp-requests.ts";
import { negotiate } from "./acp-negotiate.ts";
import { state } from "./acp-state.ts";
import { updates } from "./acp-updates.ts";
import { expectOk, judge, probe, required, startThread, type Check, type Kit } from "./clause.ts";

// The wire clauses of the generic ACP wire (plan section 7.2), run against the ACP stand-in on an
// `acp-*` surface. Each judges from what the stand-in read (its `stdin` facts, every frame the
// host sent it) and what the SDK answered. FAKE_ACP (tests/support/fake-acp.ts) sets what the
// stand-in offers for one bench. A clause arrives with the pull request that builds its rows.

const twoTurns = async (kit: Kit, bench: Bench) => {
  const thread = await startThread(kit, bench, { prompt: probe("one") });
  required(await bench.result(thread, "t0001"), "the first turn");
  await bench.idle(thread);
  expectOk(
    await bench.client.thread_send({ thread, message: probe("two"), delivery: "follow_up" }),
    "send",
  );
  return { thread, second: required(await bench.result(thread, "t0002"), "the second turn") };
};

type Conditions = (readonly [boolean, string])[];

const session: Check = async (kit) => {
  const resumed = acpBench(kit, "resume", { caps: resumable(kit) });
  const viaResume = await twoTurns(kit, resumed);
  const closed = await resumed.client.thread_close({ thread: viaResume.thread });
  const resumedOk: Conditions = [
    [viaResume.second.status === "success", `the resumed turn ended ${viaResume.second.status}`],
    [
      calls(resumed.facts(), "session/resume").length === 1,
      "a second runner did not send session/resume",
    ],
    [closed.kind === "ok", "thread_close failed"],
  ];
  // v2 resumes every agent and has no session/load.
  if (onV2(kit)) return judge(resumedOk, "new, resume and close on v2");
  const loaded = acpBench(kit, "load", {
    caps: { loadSession: true },
    replay: [{ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "replayed" } }],
  });
  const viaLoad = await twoTurns(kit, loaded);
  const fresh = acpBench(kit, "fresh", { caps: {} });
  await twoTurns(kit, fresh);
  return judge(
    [
      ...resumedOk,
      [
        calls(loaded.facts(), "session/load").length === 1,
        "an agent with loadSession only was not loaded",
      ],
      [!viaLoad.second.response.includes("replayed"), "a replayed update became the turn's answer"],
      [
        calls(fresh.facts(), "session/new").length === 2,
        "an agent with neither did not start fresh",
      ],
    ],
    "new, resume, load with its replay dropped, fresh without either",
  );
};

const meta: Check = async (kit) => {
  const marked = onV2(kit)
    ? {
        sessionUpdate: "plan_update",
        plan: { planId: "p", entries: [] },
        _meta: { "example.com/k": 1 },
      }
    : { sessionUpdate: "plan", entries: [], _meta: { "example.com/k": 1 } };
  const bench = acpBench(kit, "meta", {
    caps: resumable(kit),
    updates: [marked],
    meta: { "example.com/agent": 2 },
  });
  const thread = await startThread(kit, bench, { prompt: probe("meta") });
  required(await bench.result(thread, "t0001"), "the turn");
  const events: unknown[] = [];
  for await (const event of bench.client.events({
    thread,
    replay: true,
    until_idle: true,
    vocabulary: 2,
  }))
    events.push(event);
  const plan = events.find((event) => isRecord(event) && event["kind"] === "plan");
  // The agent's own initialize answer, `_meta` included, is kept whole in its surface row.
  const row = await surfaceRow(bench, kit.driver.id, surfaceOf(kit));
  const answer = row?.acp?.["initialize"];
  return judge(
    [
      [
        isRecord(answer) &&
          JSON.stringify(answer["_meta"]) === JSON.stringify({ "example.com/agent": 2 }),
        "the agent's initialize _meta did not reach its surface row",
      ],
      [
        isRecord(plan) && JSON.stringify(plan["_meta"]) === JSON.stringify(marked["_meta"]),
        "an update's _meta did not reach its event",
      ],
    ],
    "_meta on an update reaches its event unchanged",
  );
};

const ext: Check = async (kit) => {
  const bench = acpBench(kit, "ext", {
    caps: resumable(kit),
    requests: [{ method: "_vendor/ask", params: {} }],
  });
  const thread = await startThread(kit, bench, { prompt: probe("ext") });
  required(await bench.result(thread, "t0001"), "the turn");
  const answer = sentFrames(bench.facts()).find((frame) => frame["id"] === "agent-0");
  const error = isRecord(answer?.["error"]) ? answer["error"] : {};
  return judge(
    [[error["code"] === -32601, `an unknown _ request was answered ${JSON.stringify(answer)}`]],
    "an unknown _ request is answered -32601",
  );
};

export const ACP_CLAUSES = [
  "A01-NEGOTIATE",
  "A02-DECLARED",
  "A03-GATED",
  "A04-SESSION",
  "A05-PROMPT",
  "A06-UPDATES",
  "A07-PERMISSION",
  "A08-FS",
  "A09-TERMINAL",
  "A10-ELICIT",
  "A12-MCP",
  "A13-CANCEL",
  "A15-STATE",
  "A18-META",
  "A19-EXT",
  ...CALL_CLAUSES,
] as const;
export type AcpClauseId = (typeof ACP_CLAUSES)[number];

export const ACP_CHECKS: Readonly<Record<AcpClauseId, Check>> = {
  "A01-NEGOTIATE": negotiate,
  "A02-DECLARED": parts(declared, clientPart),
  "A03-GATED": gated,
  "A04-SESSION": parts(session, forkPart),
  "A05-PROMPT": prompt,
  "A06-UPDATES": updates,
  ...ACP_REQUEST_CHECKS,
  ...ACP_HOST_CHECKS,
  "A12-MCP": mcp,
  "A13-CANCEL": cancel,
  "A15-STATE": state,
  "A18-META": meta,
  "A19-EXT": ext,
  ...CALL_CHECKS,
};
