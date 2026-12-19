import { waitForFile } from "../core/files.ts";
import { acpBench, calls, errorCodeOf, paramsOf, replyOf, resumable } from "./acp-kit.ts";
import { WAIT_MS } from "./bench.ts";
import { expectOk, judge, probe, required, startThread, type Check } from "./clause.ts";

// A13-CANCEL (plan section 7.2): an interrupt is `session/cancel` and ends the turn interrupted,
// and a request either side withdraws with `$/cancel_request` is answered, or no longer awaited.
// The agent's withdrawal is of a permission the host holds in the thread's request window, which
// both versions have; the host's is of its own `session/new`, which an interrupt overtook.

const ASK = {
  send: {
    id: "x0",
    method: "session/request_permission",
    params: {
      sessionId: "$sessionId",
      toolCall: { toolCallId: "x0", title: "a execute", kind: "execute" },
      options: [
        { optionId: "once", name: "Allow once", kind: "allow_once" },
        { optionId: "no", name: "Reject", kind: "reject_once" },
      ],
    },
  },
  wait: false,
};
const WITHDRAW = { send: { method: "$/cancel_request", params: { requestId: "x0" } } };

export const cancel: Check = async (kit) => {
  const bench = acpBench(kit, "cancel", { caps: resumable(kit) }, ["hold"]);
  const thread = await startThread(kit, bench, { prompt: probe("cancel") });
  const held = await waitForFile(bench.held, WAIT_MS);
  expectOk(await bench.client.thread_interrupt({ thread }), "interrupt");
  const turn = required(await bench.result(thread, "t0001"), "the interrupted turn");

  const withdrawing = acpBench(kit, "cancel-request", {
    caps: resumable(kit),
    script: [ASK, WITHDRAW, { await: "x0" }],
  });
  const asked = await startThread(kit, withdrawing, {
    prompt: probe("withdraw"),
    requests: "wait",
  });
  const after = required(await withdrawing.result(asked, "t0001"), "the turn that withdrew");
  const withdrawn = errorCodeOf(replyOf(withdrawing.facts(), "x0"));

  const overtaken = acpBench(kit, "cancel-overtaken", {
    caps: resumable(kit),
    stall: "session/new",
  });
  const opening = await startThread(kit, overtaken, { prompt: probe("overtaken") });
  // The release file's `.held` sibling, as the stand-in names its `.stalled` one.
  const stalled = await waitForFile(overtaken.held.replace(/\.held$/, ".stalled"), WAIT_MS);
  expectOk(await overtaken.client.thread_interrupt({ thread: opening }), "interrupt");
  const cut = required(
    await overtaken.result(opening, "t0001"),
    "the turn interrupted while opening",
  );
  const opened = calls(overtaken.facts(), "session/new").at(0)?.["id"];
  const sent = calls(overtaken.facts(), "$/cancel_request").map(
    (frame) => paramsOf(frame)["requestId"],
  );
  return judge(
    [
      [held, "the agent never held the turn"],
      [turn.status === "interrupted", `the turn ended ${turn.status}`],
      [calls(bench.facts(), "session/cancel").length >= 1, "no session/cancel was sent"],
      [withdrawn === -32800, `a permission the agent withdrew was answered ${String(withdrawn)}`],
      [after.status === "success", `the turn that withdrew ended ${after.status}`],
      [stalled, "the agent never stalled session/new"],
      [cut.status === "interrupted", `the turn interrupted while opening ended ${cut.status}`],
      [
        opened !== undefined && sent.includes(opened),
        `the host withdrew ${JSON.stringify(sent)}, not its session/new ${String(opened)}`,
      ],
    ],
    "an interrupt is session/cancel; a request either side withdraws with $/cancel_request is answered -32800 or no longer awaited",
  );
};
