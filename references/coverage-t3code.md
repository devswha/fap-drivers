t3code coverage: 25 rows, works 8, partial 6, spec 2, planned 6, outside 3, unclassified 0

Source: `pingdotgg/t3code` at `56dbca3bc57986bfe79a86eeed0141dbe07653b2`, `packages/provider-core/src/server/ProviderAdapter.ts` and the `t3_*` tools.
Spec rows name what they wait on: a section of the event-vocabulary pull request sisyphuslabs/omo-harness-skill#39, or a call the design specifies. Planned rows name their slice in the legend below and the call it adds.

| ID | t3code names | Meaning | Verdict | Evidence or dependency |
| --- | --- | --- | --- | --- |
| model | applyModelSelection, t3_thread_configure | Set the model for the next turn; a live conversation takes it without restarting. | works | `thread_set_model` on claude/sdk, codex/app-server, codex/app-server-own, t3code/mcp, omp, omo-compatible, claude/print, codex/exec, agy/default, agy-acp/acp-v1, omo, claude/terminal, codex/terminal; applies live on claude/sdk, codex/app-server, codex/app-server-own, t3code/mcp; [proof](../scripts/tests/sdk.test.ts) |
| reasoning | t3_thread_configure | Set the thread's reasoning level, not a single turn's. The relay harness sets it only at open, so it is not claimed here. | works | `thread_set_reasoning` on claude/sdk, codex/app-server, codex/app-server-own, t3code/mcp, omp, omo-compatible, claude/print, codex/exec, agy/default, agy-acp/acp-v1; [proof](../scripts/tests/sdk.test.ts) |
| interrupt | interruptTurn, t3_thread_interrupt | Cancel a queued turn or stop a running turn. | works | `thread_interrupt` on claude/sdk, codex/app-server, codex/app-server-own, t3code/mcp, omp, omo-compatible, claude/print, codex/exec, agy/default, agy-acp/acp-v1, omo, claude/terminal, codex/terminal, agy/terminal-interactive, claude/terminal-interactive, codex/terminal-interactive; [proof](../scripts/tests/receipt-control.test.ts) |
| start | startTurn, t3_thread_send | Send a message to start a turn. | works | `thread_send` on claude/sdk, codex/app-server, codex/app-server-own, t3code/mcp, omp, omo-compatible, claude/print, codex/exec, agy/default, agy-acp/acp-v1, omo, claude/terminal, codex/terminal, agy/terminal-interactive, claude/terminal-interactive, codex/terminal-interactive; [proof](../scripts/tests/sdk.test.ts) |
| steer | steerTurn | Send a message into the running turn with delivery: steer. | works | `thread_send` on claude/sdk, codex/app-server, codex/app-server-own, t3code/mcp, omp, omo, omo-compatible; [proof](../scripts/tests/receipt-relay.test.ts) |
| fork | forkThread | Create a thread from another thread's conversation with fork_from. | works | `thread_create` on claude/sdk, codex/app-server, codex/app-server-own, t3code/mcp; [proof](../scripts/tests/surface-recovery.test.ts) |
| snapshot | readThreadSnapshot, t3_thread_read, t3_thread_wait | Read the thread and optionally wait for the turn with wait_ms. | works | `thread_read` on claude/sdk, codex/app-server, codex/app-server-own, t3code/mcp, omp, omo-compatible, claude/print, codex/exec, agy/default, agy-acp/acp-v1, omo, claude/terminal, codex/terminal, agy/terminal-interactive, claude/terminal-interactive, codex/terminal-interactive; [proof](../scripts/tests/sdk.test.ts) |
| title | applyThreadTitle | Rename a thread. | works | `thread_rename` on t3code/mcp; [proof](../scripts/tests/t3code-ops.test.ts) |
| requests | respondToRuntimeRequest, t3_pending_request | Answer approvals and questions. | partial | request_answer answers the request events the ACP harnesses (agy-acp, claude-acp) raise and the questions t3code/mcp raises through the kit's peer (tests/t3code-requests.test.ts); a permission approval cannot be answered over T3's MCP tools, so such a turn ends naming the thread to approve it in |
| permission-mode | permission mode | Change the permission mode after creation. | partial | thread_config_set sets an agent's mode or permission option on the ACP wire from the next turn, active for the built-in ACP harnesses (agy-acp, claude-acp); t3code/mcp does not offer post-create mode switches |
| configuration | t3_thread_configure | Set provider options beyond model and reasoning. | partial | thread_config_get and thread_config_set read and set an ACP agent's own options, active for the built-in ACP harnesses (agy-acp, claude-acp); t3code/mcp configures only model and reasoning |
| attachments | t3_thread_send_attachments | Send attachments along with text. | partial | thread_send and thread_create take content blocks beside text; agy-acp accepts image, audio, and resource blocks, while t3code/mcp takes text only |
| entities | plans, todos, subagents, background tasks | Show work within the turn. | spec | waits on `sisyphuslabs/omo-harness-skill#39 section 3` — event kinds for plans, todos, subagents and background tasks |
| cancel-entity | stopTask, stopSubagent | Stop one task or subagent without stopping the turn. | partial | entity_cancel stops one tool call or terminal the agent marked cancellable, on an agent attached through the ACP wire, and one subagent while it offers `capabilities.cancel`; no built-in harness marks one |
| rewind | rollbackThread | Restore the conversation to an earlier point. | spec | waits on `thread_rewind` — turn boundaries an operation could rewind to |
| sessions | acpSessionManagement | List or delete provider sessions and sign out. | partial | sessions and session_delete answer for an agent on the ACP wire that advertises them; account_logout signs out t3code/mcp (tests/t3code-ops.test.ts) as well as advertising ACP agents |
| compact | compactThread | Request context compaction. | planned | slice A4, `thread_compact`: a compaction event reports one; it cannot request one |
| continue | resumeTurn | Continue an interrupted turn without a new message. | planned | slice A4, `thread_continue` |
| queue | t3_queue | Edit, reorder or promote queued messages. | planned | slice A4, `thread_queue`: a waiting message can only wait or be canceled today |
| background-wait | awaitBackgroundTasks, t3_background_wait | Show the work the agent is waiting for. | planned | slice A4, `background_await` |
| handoff | injectHistory, provider.switch | Move work to another provider by carrying a summary to a new thread. | planned | slice A4, `thread_handoff` |
| output | t3_submit_output | Submit schema-checked output as a tool call. | planned | slice A4, `submit_output`: on the thread's MCP server; output today is native or prompted |
| merge-back | t3_thread_transfer (merge_back) | Merge a fork into its source thread. | outside | no design slice covers merging a fork back into its source thread |
| organize | t3_thread_organize, t3_thread_search | Pin, snooze and search threads. | outside | application organization; the provider layer only marks a thread archived |
| workspace | checkpoints, worktrees, scheduled tasks, PRs, title generation | Manage workspace and application workflows. | outside | application responsibilities, not provider operations |

## Legend

- A4: the new calls that fill the empty rows; designed, not built.
