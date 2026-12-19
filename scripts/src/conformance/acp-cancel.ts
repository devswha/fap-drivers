import { isRecord, waitForFile } from "../core/disk/files.ts";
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
const SUBAGENT_SCRIPT = [
  {
    send: {
      method: "session/update",
      params: {
        sessionId: "$sessionId",
        update: {
          sessionUpdate: "subagent_update",
          sessionId: "child-cancel",
          title: "cancellable child",
          state: { state: "running" },
          capabilities: { cancel: {} },
        },
      },
    },
  },
  {
    send: {
      method: "session/update",
      params: {
        sessionId: "$sessionId",
        update: {
          sessionUpdate: "subagent_update",
          sessionId: "child-orphan",
          title: "uncancellable child",
          state: { state: "running" },
        },
      },
    },
  },
];

const seenChildren = async (bench: ReturnType<typeof acpBench>, thread: string): Promise<void> => {
  const seen = new Set<string>();
  for await (const ev of bench.client.events({ thread, replay: true, vocabulary: 2 })) {
    if (isRecord(ev) && ev["kind"] === "subagent" && typeof ev["native_id"] === "string") {
      seen.add(ev["native_id"]);
      if (seen.has("child-cancel") && seen.has("child-orphan")) break;
    }
  }
};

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

  // fap#13: interrupting a parent cancels running cancellable subagents and marks non-cancellable ones orphaned.
  const spawned = acpBench(
    kit,
    "cancel-subagents",
    { caps: resumable(kit), script: SUBAGENT_SCRIPT },
    ["hold"],
  );
  const parentThread = await startThread(kit, spawned, { prompt: probe("subagent cancel") });
  const childHeld = await waitForFile(spawned.held, WAIT_MS);
  await seenChildren(spawned, parentThread);
  expectOk(await spawned.client.thread_interrupt({ thread: parentThread }), "interrupt children");
  const parentEnded = required(
    await spawned.result(parentThread, "t0001"),
    "the interrupted parent",
  );
  const cancelTargets = calls(spawned.facts(), "session/cancel").map(
    (frame) => paramsOf(frame)["sessionId"],
  );
  const rows = new Map<string, Record<string, unknown>>();
  for await (const ev of spawned.client.events({
    thread: parentThread,
    replay: true,
    until_idle: true,
    vocabulary: 2,
  })) {
    if (isRecord(ev) && ev["kind"] === "subagent" && typeof ev["native_id"] === "string") {
      rows.set(ev["native_id"], { ...ev });
    }
  }
  const cancelRow = rows.get("child-cancel");
  const orphanRow = rows.get("child-orphan");
  const cancelThread = typeof cancelRow?.["thread"] === "string" ? cancelRow["thread"] : "";
  const orphanThread = typeof orphanRow?.["thread"] === "string" ? orphanRow["thread"] : "";
  const cancelRead =
    cancelThread === ""
      ? undefined
      : expectOk(
          await spawned.client.thread_read({ thread: cancelThread }),
          "read cancelled child",
        );
  const orphanRead =
    orphanThread === ""
      ? undefined
      : expectOk(await spawned.client.thread_read({ thread: orphanThread }), "read orphaned child");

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
      [childHeld, "the subagent parent turn never held"],
      [parentEnded.status === "interrupted", `subagent parent ended ${parentEnded.status}`],
      [
        cancelTargets.includes("child-cancel") && !cancelTargets.includes("child-orphan"),
        `expected session/cancel for child-cancel only, got ${JSON.stringify(cancelTargets)}`,
      ],
      [
        cancelRow?.["state"] === "cancelled" && cancelRow?.["orphaned"] !== true,
        `cancelled child row unexpected: ${JSON.stringify(cancelRow)}`,
      ],
      [
        orphanRow?.["orphaned"] === true,
        `uncancellable child row was not marked orphaned: ${JSON.stringify(orphanRow)}`,
      ],
      [
        cancelRead?.thread.subagent?.parent_thread === parentThread &&
          cancelRead?.turn?.status === "canceled",
        `cancelled child thread read unexpected: ${JSON.stringify(cancelRead?.turn)}`,
      ],
      [
        orphanRead?.thread.subagent?.parent_thread === parentThread &&
          orphanRead?.turn?.status !== "canceled",
        `orphaned child lost link or was marked canceled: ${JSON.stringify(orphanRead?.turn)}`,
      ],
    ],
    "an interrupt is session/cancel, cancels active cancellable subagents, marks non-cancellable ones orphaned, and answers withdrawn requests",
  );
};
