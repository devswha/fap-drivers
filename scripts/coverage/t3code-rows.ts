export const source = {
  repo: "pingdotgg/t3code",
  revision: "56dbca3bc57986bfe79a86eeed0141dbe07653b2",
  adapter: "packages/provider-core/src/server/ProviderAdapter.ts",
};

/** A capability a works row may claim; render checks it against the drivers' declarations. */
export type Need = "steer" | "fork" | "reasoning";

export type Slice = { readonly id: string; readonly line: string };

/** The design's slices planned rows wait on, by the ids coverage-acp.md uses for them too. */
export const slices: readonly Slice[] = [
  { id: "A4", line: "the new calls that fill the empty rows; designed, not built" },
];

export type Works = {
  kind: "works";
  op: string;
  /** `harness` or `harness/surface` pairs; each must exist with the needed capability. */
  surfaces: readonly string[];
  proof: string;
  needs?: Need;
  /** Text the proof must contain beyond the op call, proving the capability itself. */
  proofMark?: string;
  /** Pairs claimed to apply a change to a live conversation; must declare live reconfiguration. */
  live?: readonly string[];
};
type Verdict =
  | Works
  | { kind: "partial"; detail: string }
  /** `waits`: a section of the event-vocabulary pull request (`sisyphuslabs/omo-harness-skill#39 section 6`) or a designed call. */
  | { kind: "spec"; waits: readonly string[]; topic: string }
  /** `call`: the call the slice adds for the row. */
  | { kind: "planned"; slice: string; call: string; note?: string }
  | { kind: "outside"; reason: string };
export type Row = { id: string; names: string; meaning: string; verdict: Verdict };

const row = (id: string, names: string, meaning: string, verdict: Verdict): Row => ({
  id,
  names,
  meaning,
  verdict,
});
const works = (
  op: string,
  surfaces: readonly string[],
  proof: string,
  extra: { needs?: Need; proofMark?: string; live?: readonly string[] } = {},
): Works => ({ kind: "works", op, surfaces, proof, ...extra });
const partial = (detail: string): Verdict => ({ kind: "partial", detail });
const spec = (waits: readonly string[], topic: string): Verdict => ({ kind: "spec", waits, topic });
// Every planned row of this table waits on slice A4, the calls of design sections 5.3 and 5.5.
const planned = (call: string, note?: string): Verdict =>
  note === undefined
    ? { kind: "planned", slice: "A4", call }
    : { kind: "planned", slice: "A4", call, note };
const outside = (reason: string): Verdict => ({ kind: "outside", reason });

const fork = ["claude/sdk", "codex/app-server", "codex/app-server-own", "t3code/mcp"];
const steer = [...fork, "omp", "omo", "omo-compatible"];
// The relay harness offers reasoning levels but refuses a change on a live session, so it is absent here.
const levels = [
  ...fork,
  "omp",
  "omo-compatible",
  "claude/print",
  "codex/exec",
  "agy/default",
  "agy-acp/acp-v1",
];
const modelSelection = [...levels, "omo", "claude/terminal", "codex/terminal"];
// The native CLI selects the model in its own terminal.
const all = [
  ...modelSelection,
  "agy/terminal-interactive",
  "claude/terminal-interactive",
  "codex/terminal-interactive",
];
const sdk = "tests/sdk.test.ts";

export const rows: Row[] = [
  row(
    "model",
    "applyModelSelection, t3_thread_configure",
    "Set the model for the next turn; a live conversation takes it without restarting.",
    works("thread_set_model", modelSelection, sdk, { proofMark: "--model", live: fork }),
  ),
  row(
    "reasoning",
    "t3_thread_configure",
    "Set the thread's reasoning level, not a single turn's. The relay harness sets it only at open, so it is not claimed here.",
    works("thread_set_reasoning", levels, sdk, { needs: "reasoning", proofMark: "--reasoning" }),
  ),
  row(
    "interrupt",
    "interruptTurn, t3_thread_interrupt",
    "Cancel a queued turn or stop a running turn.",
    works("thread_interrupt", all, "tests/receipt-control.test.ts"),
  ),
  row(
    "start",
    "startTurn, t3_thread_send",
    "Send a message to start a turn.",
    works("thread_send", all, sdk),
  ),
  row(
    "steer",
    "steerTurn",
    "Send a message into the running turn with delivery: steer.",
    works("thread_send", steer, "tests/receipt-relay.test.ts", {
      needs: "steer",
      proofMark: 'delivery: "steer"',
    }),
  ),
  row(
    "fork",
    "forkThread",
    "Create a thread from another thread's conversation with fork_from.",
    works("thread_create", fork, "tests/surface-recovery.test.ts", {
      needs: "fork",
      proofMark: "fork_from",
    }),
  ),
  row(
    "snapshot",
    "readThreadSnapshot, t3_thread_read, t3_thread_wait",
    "Read the thread and optionally wait for the turn with wait_ms.",
    works("thread_read", all, sdk),
  ),
  row(
    "title",
    "applyThreadTitle",
    "Rename a thread.",
    works("thread_rename", ["t3code/mcp"], "tests/t3code-ops.test.ts", {
      proofMark: "fap t3code renamed",
    }),
  ),
  row(
    "requests",
    "respondToRuntimeRequest, t3_pending_request",
    "Answer approvals and questions.",
    partial(
      "request_answer answers the request events the ACP harnesses (agy-acp, claude-acp) raise and the questions t3code/mcp raises through the kit's peer (tests/t3code-requests.test.ts); a permission approval cannot be answered over T3's MCP tools, so such a turn ends naming the thread to approve it in",
    ),
  ),
  row(
    "permission-mode",
    "permission mode",
    "Change the permission mode after creation.",
    partial(
      "thread_config_set sets an agent's mode or permission option on the ACP wire from the next turn, active for the built-in ACP harnesses (agy-acp, claude-acp); t3code/mcp does not offer post-create mode switches",
    ),
  ),
  row(
    "configuration",
    "t3_thread_configure",
    "Set provider options beyond model and reasoning.",
    partial(
      "thread_config_get and thread_config_set read and set an ACP agent's own options, active for the built-in ACP harnesses (agy-acp, claude-acp); t3code/mcp configures only model and reasoning",
    ),
  ),
  row(
    "attachments",
    "t3_thread_send_attachments",
    "Send attachments along with text.",
    partial(
      "thread_send and thread_create take content blocks beside text; agy-acp accepts image, audio, and resource blocks, while t3code/mcp takes text only",
    ),
  ),
  row(
    "entities",
    "plans, todos, subagents, background tasks",
    "Show work within the turn.",
    spec(
      ["sisyphuslabs/omo-harness-skill#39 section 3"],
      "event kinds for plans, todos, subagents and background tasks",
    ),
  ),
  row(
    "cancel-entity",
    "stopTask, stopSubagent",
    "Stop one task or subagent without stopping the turn.",
    partial(
      "entity_cancel stops one tool call or terminal the agent marked cancellable, on an agent attached through the ACP wire, and one subagent while it offers `capabilities.cancel`; no built-in harness marks one",
    ),
  ),
  row(
    "rewind",
    "rollbackThread",
    "Restore the conversation to an earlier point.",
    spec(["thread_rewind"], "turn boundaries an operation could rewind to"),
  ),
  row(
    "sessions",
    "acpSessionManagement",
    "List or delete provider sessions and sign out.",
    partial(
      "sessions and session_delete answer for an agent on the ACP wire that advertises them; account_logout signs out t3code/mcp (tests/t3code-ops.test.ts) as well as advertising ACP agents",
    ),
  ),
  row(
    "compact",
    "compactThread",
    "Request context compaction.",
    planned("thread_compact", "a compaction event reports one; it cannot request one"),
  ),
  row(
    "continue",
    "resumeTurn",
    "Continue an interrupted turn without a new message.",
    planned("thread_continue"),
  ),
  row(
    "queue",
    "t3_queue",
    "Edit, reorder or promote queued messages.",
    planned("thread_queue", "a waiting message can only wait or be canceled today"),
  ),
  row(
    "background-wait",
    "awaitBackgroundTasks, t3_background_wait",
    "Show the work the agent is waiting for.",
    planned("background_await"),
  ),
  row(
    "handoff",
    "injectHistory, provider.switch",
    "Move work to another provider by carrying a summary to a new thread.",
    planned("thread_handoff"),
  ),
  row(
    "output",
    "t3_submit_output",
    "Submit schema-checked output as a tool call.",
    planned("submit_output", "on the thread's MCP server; output today is native or prompted"),
  ),
  row(
    "merge-back",
    "t3_thread_transfer (merge_back)",
    "Merge a fork into its source thread.",
    outside("no design slice covers merging a fork back into its source thread"),
  ),
  row(
    "organize",
    "t3_thread_organize, t3_thread_search",
    "Pin, snooze and search threads.",
    outside("application organization; the provider layer only marks a thread archived"),
  ),
  row(
    "workspace",
    "checkpoints, worktrees, scheduled tasks, PRs, title generation",
    "Manage workspace and application workflows.",
    outside("application responsibilities, not provider operations"),
  ),
];
