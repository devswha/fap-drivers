import { isRecord } from "../core/disk/files.ts";
import { acpBench, resumable, versionOf } from "./acp-kit.ts";
import { definitions, instanceOf, loadSchema, variants } from "./acp-schema.ts";
import { judge, probe, required, startThread, type Check } from "./clause.ts";

// A06-UPDATES: every `session/update` variant of the pinned schema of the surface's version,
// sent by the stand-in during a turn, reaches the stream as the kind plan Appendix A and B give it.

const SHARED: Readonly<Record<string, string>> = {
  user_message_chunk: "message_chunk",
  agent_message_chunk: "message_chunk",
  agent_thought_chunk: "message_chunk",
  tool_call_update: "tool_call",
  plan_update: "plan",
  plan_removed: "plan_removed",
  available_commands_update: "commands",
  config_option_update: "config",
  session_info_update: "info",
  usage_update: "usage",
  notice: "notice",
  compaction_update: "compaction",
  compaction_summary_chunk: "compaction_chunk",
  subagent_update: "subagent",
  session_message: "peer_message",
  session_message_chunk: "peer_message_chunk",
  prompt_suggestions_update: "other",
  cursor_update: "other",
};

/** The event kind each v1 `session/update` variant of the pinned schema folds to. */
export const UPDATE_KINDS: Readonly<Record<string, string>> = {
  ...SHARED,
  tool_call: "tool_call",
  plan: "plan",
  current_mode_update: "config",
};

/** The event kind each v2 `session/update` variant of the pinned schema folds to. */
export const UPDATE_KINDS_V2: Readonly<Record<string, string>> = {
  ...SHARED,
  user_message: "message",
  agent_message: "message",
  agent_thought: "message",
  state_update: "state",
  tool_call_content_chunk: "tool_call_chunk",
  terminal_update: "terminal",
  terminal_output_chunk: "terminal_chunk",
  replay_complete: "replay_complete",
};

export const updates: Check = async (kit) => {
  const version = versionOf(kit);
  const kinds = version === "v2" ? UPDATE_KINDS_V2 : UPDATE_KINDS;
  const schema = definitions(await loadSchema(`schema/${version}/schema.unstable.json`));
  // Each variant carries its name in its _meta, which the fold keeps, so each event says which
  // variant it came from and its kind is checked against that variant's.
  const MARK = "conformance/variant";
  const sent = [...variants(schema, "SessionUpdate", "sessionUpdate")].map(([variant, node]) => {
    const instance = instanceOf(schema, node, variant);
    return { ...(isRecord(instance) ? instance : {}), _meta: { [MARK]: variant } };
  });
  const bench = acpBench(kit, "updates", { caps: resumable(kit), updates: sent });
  const thread = await startThread(kit, bench, { prompt: probe("updates") });
  required(await bench.result(thread, "t0001"), "the turn");
  const folded = new Map<string, string>();
  for await (const event of bench.client.events({
    thread,
    replay: true,
    until_idle: true,
    vocabulary: 2,
  })) {
    // An `other` event keeps the agent's update whole, its _meta inside it.
    const own: unknown = Object.entries(event).find(([name]) => name === "_meta")?.[1];
    const inner: unknown = Object.entries(event).find(([name]) => name === "update")?.[1];
    const marked: unknown =
      own ??
      (isRecord(inner) ? Object.entries(inner).find(([name]) => name === "_meta")?.[1] : undefined);
    const variant = isRecord(marked) ? marked[MARK] : undefined;
    if (typeof variant === "string") folded.set(variant, event.kind);
  }
  const wrong = Object.entries(kinds).flatMap(([variant, kind]) =>
    folded.get(variant) === kind ? [] : [`${variant} -> ${folded.get(variant) ?? "nothing"}`],
  );
  return judge(
    [
      [sent.length === Object.keys(kinds).length, `the schema has ${sent.length} variants`],
      [wrong.length === 0, `variants folded to another kind: ${wrong.join(", ")}`],
    ],
    `every ${version} session/update variant of the pinned schema reaches the stream as its kind`,
  );
};
