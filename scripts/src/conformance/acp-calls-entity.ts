import { waitForFile } from "../core/disk/files.ts";
import { acpBench, calls, onV2, paramsOf, resumable } from "./acp-kit.ts";
import { WAIT_MS } from "./bench.ts";
import { expectOk, judge, probe, required, startThread, type Check } from "./clause.ts";

// A16: one entity of a running turn cancelled, through the call the agent offers.

// A tool call and a terminal the agent marks cancellable (v2's `capabilities.cancel`), and one
// it does not: v2 cancels each marked one by its own method; v1 has no such method, so there
// every entity cancel is refused and nothing is sent.
const tool = (id: string, cancel: boolean) => ({
  sessionUpdate: "tool_call_update",
  toolCallId: id,
  title: `run ${id}`,
  kind: "execute",
  status: "in_progress",
  ...(cancel ? { capabilities: { cancel: {} } } : {}),
});
const terminalUpdate = (id: string) => ({
  sessionUpdate: "terminal_update",
  terminalId: id,
  command: "sleep",
  capabilities: { cancel: {} },
});

export const entity: Check = async (kit) => {
  const v2 = onV2(kit);
  const updates = v2
    ? [tool("call-1", true), tool("call-2", false), terminalUpdate("term-1")]
    : [
        {
          sessionUpdate: "tool_call",
          toolCallId: "call-1",
          title: "run call-1",
          status: "in_progress",
          // Marked as v2 would mark it, so the v1 refusal is the version's and not the mark's.
          capabilities: { cancel: {} },
        },
      ];
  const bench = acpBench(kit, "entity", { caps: resumable(kit), updates }, ["hold"]);
  const thread = await startThread(kit, bench, { prompt: probe("entity") });
  const held = await waitForFile(bench.held, WAIT_MS);
  const cancel = (kind: "tool_call" | "terminal", entity_id: string) =>
    bench.client.entity_cancel({ thread, entity: kind, entity_id });
  const codeOf = (answer: Awaited<ReturnType<typeof cancel>>) =>
    answer.kind === "error"
      ? `${answer.error.code}/${String(answer.error.details?.["reason"])}`
      : "ok";
  const toolAnswer = await cancel("tool_call", "call-1");
  const marks: (readonly [boolean, string])[] = [[held, "the agent never held the turn"]];
  if (v2) {
    const refused = await cancel("tool_call", "call-2");
    const term = await cancel("terminal", "term-1");
    const unknown = await cancel("terminal", "term-9");
    const sentTool = calls(bench.facts(), "tool_call/cancel");
    const sentTerm = calls(bench.facts(), "terminal/cancel");
    marks.push(
      [toolAnswer.kind === "ok", `a cancellable tool call answered ${codeOf(toolAnswer)}`],
      [
        sentTool.length === 1 && paramsOf(sentTool[0])["toolCallId"] === "call-1",
        `tool_call/cancel was sent ${JSON.stringify(sentTool)}`,
      ],
      [term.kind === "ok", `a cancellable terminal answered ${codeOf(term)}`],
      [
        sentTerm.length === 1 && paramsOf(sentTerm[0])["terminalId"] === "term-1",
        `terminal/cancel was sent ${JSON.stringify(sentTerm)}`,
      ],
      [
        codeOf(refused) === "unsupported/entity_uncancellable",
        `a tool call without capabilities.cancel answered ${codeOf(refused)}`,
      ],
      [
        codeOf(unknown) === "not_found/entity_unknown",
        `an unknown terminal answered ${codeOf(unknown)}`,
      ],
    );
  } else {
    marks.push(
      [
        codeOf(toolAnswer) === "unsupported/entity_uncancellable",
        `a v1 tool call cancel answered ${codeOf(toolAnswer)}`,
      ],
      [
        calls(bench.facts(), "tool_call/cancel").length === 0,
        "a v1 agent was sent tool_call/cancel",
      ],
    );
  }
  expectOk(await bench.client.thread_interrupt({ thread }), "interrupt");
  required(await bench.result(thread, "t0001"), "the turn");
  const idle = await cancel("tool_call", "call-1");
  marks.push([
    codeOf(idle) === "not_found/no_running_turn",
    `a cancel with no turn running answered ${codeOf(idle)}`,
  ]);
  return judge(
    marks,
    "one entity of a running turn is cancelled by its own method on v2 when the agent marks it; refused otherwise",
  );
};
