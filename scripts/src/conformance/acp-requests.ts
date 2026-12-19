import { isRecord, type Json } from "../core/disk/files.ts";
import { decide, type ApprovalKind } from "../driver-kit/approvals.ts";
import type { Preset } from "../driver-kit/capabilities.ts";
import { acpBench, replyOf, resumable, resultOf } from "./acp-kit.ts";
import type { Bench } from "./bench.ts";
import { expectOk, judge, probe, required, startThread, type Check, type Kit } from "./clause.ts";

// A07-PERMISSION and A10-ELICIT (plan section 7.2): what the agent asks the host to decide becomes
// a `request` that the preset or a caller answers, recorded as an event pair, and the agent reads
// the answer. Each judges from the stand-in's script (tests/support/fake-acp.ts) and the replies
// the host wrote it. A07's refused allow over the host's preset ceiling is not here: a kit run
// cannot set the ceiling of the host it runs on, so tests/acp-request-ceiling.test.ts proves it.

const OPTIONS = [
  { optionId: "once", name: "Allow once", kind: "allow_once" },
  { optionId: "always", name: "Allow always", kind: "allow_always" },
  { optionId: "no", name: "Reject", kind: "reject_once" },
];
const KINDS: readonly (readonly [string, ApprovalKind])[] = [
  ["edit", "file_change"],
  ["execute", "command"],
  ["fetch", "permission"],
];

const asking = (id: string, kind: string): Json => ({
  send: {
    id,
    method: "session/request_permission",
    params: {
      sessionId: "$sessionId",
      toolCall: { toolCallId: id, title: `a ${kind}`, kind },
      options: OPTIONS,
    },
  },
});

const vocabulary = async (bench: Bench, thread: string): Promise<Json[]> => {
  const events: Json[] = [];
  for await (const event of bench.client.events({
    thread,
    replay: true,
    until_idle: true,
    vocabulary: 2,
  }))
    if (isRecord(event)) events.push(event);
  return events;
};

const firstRequest = async (bench: Bench, thread: string): Promise<string> => {
  for await (const event of bench.client.events({ thread, replay: true, vocabulary: 2 })) {
    if (isRecord(event) && event["kind"] === "request" && typeof event["request_id"] === "string")
      return event["request_id"];
  }
  return "";
};

const selected = (bench: Bench, id: string): unknown => {
  const outcome = resultOf(replyOf(bench.facts(), id))["outcome"];
  return isRecord(outcome) ? (outcome["optionId"] ?? outcome["outcome"]) : undefined;
};

const underPreset = async (kit: Kit, preset: Preset) => {
  const script = KINDS.map(([kind], at) => asking(`p${at}`, kind));
  const bench = acpBench(kit, `permission-${preset}`, { caps: resumable(kit), script });
  const thread = await startThread(kit, bench, {
    prompt: probe("permission"),
    permission_preset: preset,
  });
  const turn = required(await bench.result(thread, "t0001"), `the turn under ${preset}`);
  const events = await vocabulary(bench, thread);
  const pairs = ["request", "request_resolved"].map(
    (kind) => events.filter((event) => event["kind"] === kind).length,
  );
  return [
    [turn.status === "success", `under ${preset} the turn ended ${turn.status}`],
    ...KINDS.map(([kind, approval], at) => {
      const expected = decide(preset, approval) === "allow" ? "once" : "no";
      const got = selected(bench, `p${at}`);
      return [got === expected, `under ${preset} a ${kind} was answered ${String(got)}`] as const;
    }),
    [pairs[0] === 3 && pairs[1] === 3, `under ${preset} the event pairs were ${pairs.join("/")}`],
  ] as const;
};

const permission: Check = async (kit) => {
  const presets = (kit.surface ?? kit.driver).capabilities.presets;
  const byPreset = (await Promise.all(presets.map((preset) => underPreset(kit, preset)))).flat();

  const windowed = acpBench(kit, "permission-caller", {
    caps: resumable(kit),
    script: [asking("c0", "execute")],
  });
  const answered = await startThread(kit, windowed, {
    prompt: probe("permission caller"),
    requests: { answer_ms: 600_000 },
  });
  const request_id = await firstRequest(windowed, answered);
  const answer = await windowed.client.request_answer({
    thread: answered,
    request_id,
    option_id: "no",
  });
  required(await windowed.result(answered, "t0001"), "the answered turn");

  const waiting = acpBench(kit, "permission-interrupt", {
    caps: resumable(kit),
    script: [asking("w0", "execute")],
  });
  const held = await startThread(kit, waiting, {
    prompt: probe("permission wait"),
    requests: "wait",
  });
  await firstRequest(waiting, held);
  expectOk(await waiting.client.thread_interrupt({ thread: held }), "interrupt");
  const stopped = required(await waiting.result(held, "t0001"), "the interrupted turn");
  return judge(
    [
      ...byPreset,
      [answer.kind === "ok", `request_answer said ${JSON.stringify(answer)}`],
      [
        selected(windowed, "c0") === "no",
        `the caller's answer reached the agent as ${String(selected(windowed, "c0"))}`,
      ],
      [stopped.status === "interrupted", `the interrupted turn ended ${stopped.status}`],
      [
        selected(waiting, "w0") === "cancelled",
        `an interrupt answered ${String(selected(waiting, "w0"))}`,
      ],
    ],
    "each kind under each preset gets the table's option; a caller answers in the window; an interrupt cancels",
  );
};

const elicitation: Check = async (kit) => {
  const form = acpBench(kit, "elicit-form", {
    caps: resumable(kit),
    script: [
      {
        send: {
          id: "f0",
          method: "elicitation/create",
          params: {
            sessionId: "$sessionId",
            mode: "form",
            message: "Your name?",
            requestedSchema: { type: "object", properties: { name: { type: "string" } } },
          },
        },
      },
    ],
  });
  const asked = await startThread(kit, form, { prompt: probe("elicit form") });
  required(await form.result(asked, "t0001"), "the form turn");
  const declined = resultOf(replyOf(form.facts(), "f0"))["action"];

  const url = acpBench(kit, "elicit-url", {
    caps: resumable(kit),
    script: [
      {
        send: {
          id: "u0",
          method: "elicitation/create",
          params: {
            sessionId: "$sessionId",
            mode: "url",
            message: "Sign in",
            url: "https://example.com/sign-in",
            elicitationId: "e1",
          },
        },
        wait: false,
      },
      { send: { method: "elicitation/complete", params: { elicitationId: "e1" } } },
      { await: "u0" },
    ],
  });
  const linked = await startThread(kit, url, { prompt: probe("elicit url"), requests: "wait" });
  required(await url.result(linked, "t0001"), "the URL turn");
  const completed = resultOf(replyOf(url.facts(), "u0"))["action"];
  const resolved = (await vocabulary(url, linked)).find(
    (event) => event["kind"] === "request_resolved",
  );
  return judge(
    [
      [declined === "decline", `the preset answered a form ${String(declined)}`],
      [completed === "accept", `elicitation/complete answered ${String(completed)}`],
      [
        isRecord(resolved?.["by"]) && resolved["by"]["actor"] === "agent",
        `the URL request was resolved by ${JSON.stringify(resolved?.["by"])}`,
      ],
    ],
    "a form is declined by the fallback; a URL request ends at the agent's elicitation/complete",
  );
};

export const ACP_REQUEST_CHECKS = { "A07-PERMISSION": permission, "A10-ELICIT": elicitation };
