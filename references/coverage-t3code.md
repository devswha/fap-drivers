t3code coverage: 25 rows, works 7, partial 1, spec 8, planned 6, outside 3, unclassified 0

Source: `pingdotgg/t3code` at `56dbca3bc57986bfe79a86eeed0141dbe07653b2`, `packages/provider-core/src/server/ProviderAdapter.ts` and the `t3_*` tools.
Spec rows wait on the event-vocabulary tracking issue #38. Planned rows cite the slices in the legend below.

| ID | t3code names | Meaning | Verdict | Evidence or dependency |
| --- | --- | --- | --- | --- |
| model | applyModelSelection, t3_thread_configure | Set the model for the next turn; a live conversation takes it without restarting. | works | `thread_set_model` on claude/sdk, codex/app-server, codex/app-server-own, omp, omo-compatible, claude/print, codex/exec, agy, agy-acp, omo, claude/terminal, codex/terminal; applies live on claude/sdk, codex/app-server, codex/app-server-own; [proof](../scripts/tests/sdk.test.ts) |
| reasoning | t3_thread_configure | Set the thread's reasoning level, not a single turn's. The relay harness sets it only at open, so it is not claimed here. | works | `thread_set_reasoning` on claude/sdk, codex/app-server, codex/app-server-own, omp, omo-compatible, claude/print, codex/exec, agy, agy-acp; [proof](../scripts/tests/sdk.test.ts) |
| interrupt | interruptTurn, t3_thread_interrupt | Cancel a queued turn or stop a running turn. | works | `thread_interrupt` on claude/sdk, codex/app-server, codex/app-server-own, omp, omo-compatible, claude/print, codex/exec, agy, agy-acp, omo, claude/terminal, codex/terminal; [proof](../scripts/tests/receipt-control.test.ts) |
| start | startTurn, t3_thread_send | Send a message to start a turn. | works | `thread_send` on claude/sdk, codex/app-server, codex/app-server-own, omp, omo-compatible, claude/print, codex/exec, agy, agy-acp, omo, claude/terminal, codex/terminal; [proof](../scripts/tests/sdk.test.ts) |
| steer | steerTurn | Send a message into the running turn with delivery: steer. | works | `thread_send` on claude/sdk, codex/app-server, codex/app-server-own, omp, omo, omo-compatible; [proof](../scripts/tests/receipt-relay.test.ts) |
| fork | forkThread | Create a thread from another thread's conversation with fork_from. | works | `thread_create` on claude/sdk, codex/app-server, codex/app-server-own; [proof](../scripts/tests/surface-recovery.test.ts) |
| snapshot | readThreadSnapshot, t3_thread_read, t3_thread_wait | Read the thread and optionally wait for the turn with wait_ms. | works | `thread_read` on claude/sdk, codex/app-server, codex/app-server-own, omp, omo-compatible, claude/print, codex/exec, agy, agy-acp, omo, claude/terminal, codex/terminal; [proof](../scripts/tests/sdk.test.ts) |
| title | applyThreadTitle | Rename a thread. | partial | changes only the harness record, not the provider title |
| requests | respondToRuntimeRequest, t3_pending_request | Answer approvals and questions. | spec | issue #38 — approvals and questions answered through request events |
| permission-mode | permission mode | Change the permission mode after creation. | spec | issue #38 — a config option for the permission mode, fixed at creation today |
| configuration | t3_thread_configure | Set provider options beyond model and reasoning. | spec | issue #38 — config events carrying provider options |
| attachments | t3_thread_send_attachments | Send attachments along with text. | spec | issue #38 — content blocks carrying attachments with a message |
| entities | plans, todos, subagents, background tasks | Show work within the turn. | spec | issue #38 — event kinds for plans, todos, subagents and background tasks |
| cancel-entity | stopTask, stopSubagent | Stop one task or subagent without stopping the turn. | spec | issue #38 — cancelling one tool call or subagent without stopping the turn |
| rewind | rollbackThread | Restore the conversation to an earlier point. | spec | issue #38 — turn boundaries an operation could rewind to |
| sessions | acpSessionManagement | List or delete provider sessions and sign out. | spec | issue #38 — session listing, deletion and sign-out beyond imported conversations |
| compact | compactThread | Request context compaction. | planned | slice compaction: a compaction event reports one; it cannot request one |
| continue | resumeTurn | Continue an interrupted turn without a new message. | planned | slice continuation |
| queue | t3_queue | Edit, reorder or promote queued messages. | planned | slice queue: a waiting message can only wait or be canceled today |
| background-wait | awaitBackgroundTasks, t3_background_wait | Show the work the agent is waiting for. | planned | slice background |
| handoff | injectHistory, provider.switch | Move work to another provider. | planned | slice handoff |
| output | t3_submit_output | Submit schema-checked output as a tool call. | planned | slice output: output today is native or prompted |
| merge-back | t3_thread_transfer (merge_back) | Merge a fork into its source thread. | outside | no design slice covers merging a fork back into its source thread |
| organize | t3_thread_organize, t3_thread_search | Pin, snooze and search threads. | outside | application organization; the provider layer only marks a thread archived |
| workspace | checkpoints, worktrees, scheduled tasks, PRs, title generation | Manage workspace and application workflows. | outside | application responsibilities, not provider operations |

## Legend

- compaction: asking a running thread to compact its own context; designed, not built.
- continuation: continuing an interrupted turn without a new message; designed, not built.
- queue: editing, reordering or promoting messages that wait for a turn; designed, not built.
- background: showing which background work the agent still waits for; designed, not built.
- handoff: moving a thread to another provider by carrying a summary; designed, not built.
- output: submitting schema-checked output as a tool call of the thread; designed, not built.
