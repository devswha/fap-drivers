import { parseJsonLine } from "../core/disk/files.ts";
import { isRecord } from "../core/disk/files.ts";
import { acpBench, calls, onV2, paramsOf, surfaceOf } from "./acp-kit.ts";
import { expectOk, judge, probe, required, type Check, type Kit } from "./clause.ts";

// A17: the agent's own sessions, listed, deleted and adopted.

const said = (kit: Kit, text: string) =>
  onV2(kit)
    ? { sessionUpdate: "agent_message", messageId: "m-old", content: [{ type: "text", text }] }
    : { sessionUpdate: "agent_message_chunk", content: { type: "text", text } };

// Adoption: a thread made from one of the agent's own sessions loads it and keeps the history the
// load replays, once; list and delete join this clause with their calls.
export const sessions: Check = async (kit) => {
  // v1 adopts by session/load; v2 by session/resume from the start of its history.
  // On v1 the agent can both load and resume, as the Claude adapter can: adoption must load.
  const oldCall = onV2(kit)
    ? { sessionUpdate: "tool_call_update", toolCallId: "old-call", title: "old", status: "failed" }
    : { sessionUpdate: "tool_call", toolCallId: "old-call", title: "old", status: "failed" };
  const bench = acpBench(kit, "adopt", {
    caps: onV2(kit) ? {} : { loadSession: true, sessionCapabilities: { resume: {} } },
    replay: [said(kit, "from before"), oldCall],
  });
  const created = expectOk(
    await bench.client.thread_create({
      ...bench.create,
      harness: kit.driver.id,
      session: "agent-session-1",
      prompt: probe("adopted"),
    }),
    "adopt",
  );
  const thread = created.thread.thread;
  const first = required(await bench.result(thread, "t0001"), "the first turn");
  // The history is the session's, not the first turn's: none of it in that turn's own lines.
  const narrated: string[] = [];
  for await (const event of bench.client.events({ thread, replay: true, until_idle: true }))
    if (event.kind === "assistant" || event.kind === "tool") narrated.push(JSON.stringify(event));
  await bench.idle(thread);
  expectOk(
    await bench.client.thread_send({ thread, message: probe("again"), delivery: "follow_up" }),
    "send",
  );
  required(await bench.result(thread, "t0002"), "the second turn");
  const kinds: string[] = [];
  const texts: string[] = [];
  for await (const event of bench.client.events({
    thread,
    replay: true,
    until_idle: true,
    vocabulary: 2,
  })) {
    kinds.push(event.kind);
    const json: unknown = event;
    const content = isRecord(json) ? json["content"] : undefined;
    if (event.kind === "message_chunk" && isRecord(content)) texts.push(String(content["text"]));
    if (event.kind === "message" && Array.isArray(content) && isRecord(content[0]))
      texts.push(String(content[0]["text"]));
  }
  const loads = calls(bench.facts(), onV2(kit) ? "session/resume" : "session/load");
  const replayAt = kinds.indexOf("replay_complete");
  const said_kind = onV2(kit) ? "message" : "message_chunk";
  // The agent's own sessions: listed a page at a time and deleted, when it advertises them.
  const listing = acpBench(kit, "list", {
    caps: onV2(kit)
      ? { session: { delete: {} } }
      : { sessionCapabilities: { list: {}, delete: {} } },
    sessions: [{ sessionId: "s1", cwd: "/w" }],
    next_cursor: "p2",
  });
  await listing.serving;
  const page = await listing.client.sessions({ harness: kit.driver.id, surface: surfaceOf(kit) });
  const next = await listing.client.sessions({
    harness: kit.driver.id,
    surface: surfaceOf(kit),
    cursor: "p2",
  });
  const cursorSent = calls(listing.facts(), "session/list").map(
    (frame) => paramsOf(frame)["cursor"],
  );
  // The short-lived agent that lists is started on the surface's own version: the initialize of
  // the process that sent session/list asked that version.
  const versions = new Map<number, unknown>();
  const listers = new Set<number>();
  for (const fact of listing.facts()) {
    if (fact.kind !== "stdin") continue;
    const frame = parseJsonLine(fact.text);
    if (frame?.["method"] === "initialize")
      versions.set(fact.pid, paramsOf(frame)["protocolVersion"]);
    if (frame?.["method"] === "session/list") listers.add(fact.pid);
  }
  const asked = [...listers].map((pid) => versions.get(pid));
  const wantedVersion = onV2(kit) ? 2 : 1;
  const deleted = await listing.client.session_delete({
    harness: kit.driver.id,
    surface: surfaceOf(kit),
    session_id: "s1",
  });
  const unlisted = acpBench(kit, "unlisted", { caps: {} });
  await unlisted.serving;
  // v2 lists every agent's sessions, so only deletion is gated there.
  const refused = onV2(kit)
    ? await unlisted.client.session_delete({
        harness: kit.driver.id,
        surface: surfaceOf(kit),
        session_id: "s1",
      })
    : await unlisted.client.sessions({ harness: kit.driver.id, surface: surfaceOf(kit) });
  const refusedMethod = onV2(kit) ? "session/delete" : "session/list";
  return judge(
    [
      [
        page.kind === "ok" && page["next_cursor"] === "p2" && Array.isArray(page["sessions"]),
        "sessions did not answer the agent's page",
      ],
      [
        next.kind === "ok" && next["next_cursor"] === undefined && cursorSent.includes("p2"),
        `the next page sent cursors ${JSON.stringify(cursorSent)}`,
      ],
      [
        asked.length > 0 && asked.every((version) => version === wantedVersion),
        `session/list went to agents initialized as ${JSON.stringify(asked)}`,
      ],
      [
        deleted.kind === "ok" &&
          paramsOf(calls(listing.facts(), "session/delete")[0])["sessionId"] === "s1",
        "session_delete did not send session/delete",
      ],
      [
        refused.kind === "error" && calls(unlisted.facts(), refusedMethod).length === 0,
        `an agent that does not offer it was sent ${refusedMethod}`,
      ],
      [calls(bench.facts(), "session/new").length === 0, "an adopted session was made anew"],
      [
        paramsOf(loads[0])["sessionId"] === "agent-session-1",
        `the adopting call named ${JSON.stringify(paramsOf(loads[0])["sessionId"])}`,
      ],
      [texts[0] === "from before", `the history began ${JSON.stringify(texts[0])}`],
      [
        (first.failures?.count ?? 0) === 0 && !first.response.includes("from before"),
        `the first turn took the history as its own: ${JSON.stringify(first.failures)}`,
      ],
      [
        narrated.every((line) => !line.includes("from before") && !line.includes("old-call")),
        `the history was narrated into the turn: ${narrated.join(" ")}`,
      ],
      [
        kinds.filter((kind) => kind === "replay_complete").length === 1,
        `replay_complete came ${kinds.filter((kind) => kind === "replay_complete").length} times`,
      ],
      [
        replayAt > kinds.indexOf(said_kind) && replayAt < kinds.lastIndexOf("message_chunk"),
        `replay_complete stood at ${replayAt} in ${kinds.join(",")}`,
      ],
    ],
    "an adopted session's history reaches the log once, ended by replay_complete; list and delete when advertised",
  );
};
