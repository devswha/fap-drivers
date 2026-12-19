# FAP events: the entity vocabulary as built

A thread's events are one log, `events.ndjson` in the thread's folder, read by `events()`, `watch`, a Link's `subscribe` and `thread_read`. Two vocabularies are written side by side. Vocabulary 1 is the stream every caller has read since the first host: `turn_started`, `assistant`, `tool`, `thinking`, `usage`, `notice`, `steered`, `turn_ended`. Vocabulary 2 is the entity vocabulary this page describes: messages, tool calls, terminals, plans, requests and the rest, each an entity with an id that later events update. It was designed in PR sisyphuslabs/omo-harness-skill#39 (issue sisyphuslabs/omo-harness-skill#38) as a superset of ACP v2's session updates and built in P2 (sisyphuslabs/omo-harness-skill#168), P3 (sisyphuslabs/omo-harness-skill#170) and P9 (sisyphuslabs/omo-harness-skill#181) of the ACP plan.

Parts of the design the host does not build yet are marked **spec only** and tracked in #10: hooks, the thread graph, the combined state view, fleet-scope events, a turn's cause, and the reduction rules a consumer applies. Section 13 lists the clause that judges each part, and which clauses run.

## 1. The model

An entity is a message, a tool call, a terminal, a plan, a compaction, a request or a child thread, keyed by its kind and its id. Two kinds of event change one:

- An **upsert** (`message`, `tool_call`, `terminal`, `plan`, `compaction`, `request`, `subagent`) carries the fields it sets. The host writes an upsert for an entity it has not written before when the harness first names it, and again each time the harness changes it, with the fields the harness gave.
- A **chunk** (`message_chunk`, `peer_message_chunk`, `tool_call_chunk`, `terminal_chunk`, `compaction_chunk`) appends one content block, or bytes for a terminal, to its entity.

A message without an id from the harness gets one the host mints, `<turn>-<n>`, and keeps for the chunks that follow it in the same turn. **Spec only:** how a consumer reduces events to entities: that an upsert for an unseen id creates the entity, that an absent field leaves a value and `null` clears it, and that an entity keeps the position of its first event (E02 to E04). The host never writes `null` to clear a field.

## 2. The envelope

Every line of the log is one JSON object with `seq`, `turn_id` and `at` (an ISO time), then the event's own fields. A vocabulary 2 line also has `v: 2`.

- `seq` increases by one per thread, with no gap, over both vocabularies and every runner the thread has had (E01).
- `turn_id` is the turn the line belongs to. A line a harness writes between turns, such as an update after its turn ended, is held and written in the next turn.
- `_meta`, on any event and inside content blocks, is the harness's own metadata and is kept unchanged.

`events({ thread, vocabulary })` chooses the stream. Without `vocabulary`, or with `1`, it yields vocabulary 1 exactly as before vocabulary 2 existed. With `2` it yields every vocabulary 2 line and the turn's lifecycle lines (`turn_started`, `steered`, `turn_ended`), which both vocabularies share, and none of vocabulary 1's other kinds. `hello` answers `vocabularies: [1, 2]`, the vocabularies the host serves; a caller that asks a host for one it does not list is refused before anything is sent.

## 3. Event kinds

Field names are ACP's in snake_case. Nested values the host only passes on (content blocks, diffs, schemas, a plan's entries) are kept as the harness wrote them, in FAP's names.

| Kind | Entity id | Fields |
|---|---|---|
| `message` | `message_id` | `role` (`user`, `assistant`, `thought`, `system`), `content?` (blocks), `name?` |
| `message_chunk` | `message_id` | `role`, `content` (one block) |
| `peer_message` | `message_id` | `sender?`, `recipient?`, `sender_message_id?`, `recipient_message_id?`, `content?` |
| `peer_message_chunk` | `message_id` | `content` |
| `tool_call` | `tool_call_id` | `name?`, `title?`, `tool_kind?`, `status?`, `content?`, `locations?`, `raw_input?`, `raw_output?`, `parent_tool_call_id?`, `capabilities?`, `agent_status?` (the status as the agent sent it, when it is none of the known six) |
| `tool_call_chunk` | `tool_call_id` | `content` (one tool call content: `content`, `diff`, `terminal`, `thread`) |
| `terminal` | `terminal_id` | `command?`, `cwd?`, `output?`, `exit_status?` (`exit_code`, `signal`), `size?`, `truncated?`, `capabilities?` |
| `terminal_chunk` | `terminal_id` | `data` (base64 bytes) |
| `plan` | `plan_id` | `entries?`, `markdown?`, `path?`, `plan_meta?` (the plan object's own `_meta`, when the update carries one beside it) |
| `plan_removed` | `plan_id` | |
| `state` | | `state` (as the agent names it, such as `running`, `idle`, `requires_action`), `stop_reason?`, `background?`, `usage?` and `error?` (an idle state's: the turn's token usage and the error that ended it) |
| `info` | | the session's title and what else the harness reports about it |
| `usage` | | `input_tokens?`, `output_tokens?`, `thinking_tokens?`, `cache_read_tokens?`, `cache_write_tokens?`, `total_tokens?`, `context_used?`, `context_size?`, `cost?` (`amount`, `currency`) |
| `notice` | | `severity` (`info`, `warning`, `error`), `title`, `description?` |
| `config` | | `options`: the session's whole current set of options, each `{ id, name, category?, type, current_value, options? }`. A value the agent refuses is a `notice` of the turn, and the next `config` says what the agent holds |
| `commands` | | `commands`: the commands the agent offers |
| `compaction` | `compaction_id` | `status?`, `summary?`, `error?`, `tokens_before?`, `tokens_after?`, `trigger?`, `reason?` |
| `compaction_chunk` | `compaction_id` | `content` |
| `subagent` | `thread` | a child thread the harness started (fap#11): `parent_turn_id?`, `tool_call_id?`, `native_id?`, `title?`, `description?`, `agent_type?`, `cwd?`, `additional_directories?`, `state?` (`running`, `requires_action`, `idle`, `completed`, `failed`, `cancelled`, `unknown`), `state_snapshot?`, `request_id?` (the child's open request while `requires_action`), `capabilities?` (`cancel?`, `message?`). The child's own events are on the child thread's stream, never the parent's |
| `request` | `request_id` | `request_kind`, `approval_kind?`, `title`, `description?`, `subject?`, `options?`, `schema?`, `url?`, `blocking`, `deadline?`, `fallback?` (section 6) |
| `request_resolved` | `request_id` | `outcome`, `answer?`, `by?` (section 6) |
| `replay_complete` | | the end of an adopted session's history (section 9) |
| `other` | | `update`: an ACP `session/update` variant the host does not map, kept whole; or `event`: a stored kind of a newer host |

A tool call's `status` is `pending`, `in_progress`, `paused`, `completed`, `failed` or `cancelled`; a status the harness invents is kept with a `_` in front, and `agent_status` keeps it exactly as sent. A tool call that ends `failed` counts in the turn's `failures` as a vocabulary 1 tool line does. `scripts/src/core/events/vocabulary-schema.ts` holds every kind as JSON Schema, and `tools/render-events-schema.ts` writes it for FAP's `schema/events.json`.

## 4. Content blocks

A block is `text`, `image` (`data`, `mime_type`), `audio` (`data`, `mime_type`), `resource_link` or `resource` (an embedded resource), or a block of a type the host does not know, kept whole. The same blocks are what the `content` parameter of `thread_send` and `thread_create` takes; `references/sdk.md` section 4 gives their limits.

## 5. Turns and state

Each turn's lines lie between its `turn_started` and its `turn_ended`, and no line of the turn follows its `turn_ended` (E05). A message sent into a running turn is a `steered` line of that turn.

Only the ACP wire writes `state`. On v1, which has no session state, it writes `state: "idle"` with the agent's stop reason when the prompt's reply ends the turn. On v2 every `state_update` the agent sends is a `state` event, with the state the agent names (`unknown` when it names none), and the `idle` that ends a turn carries its stop reason, its usage and the error that ended it. **Spec only:** `state` from every harness, and `unknown` written when the host itself loses sight of a harness (E06, E07); today a turn whose runner died ends `lost`.

## 6. Requests

A request is what a harness asks its client and waits on: a permission, a question, an elicitation. It is raised as a `request` and resolved exactly once by a `request_resolved`. A harness raises requests when its driver serves them through the driver kit's peer; the ACP wire does, and the dedicated drivers (Claude SDK, Codex app-server, omp, omo) answer their approvals through their own hook and say the decision as a vocabulary 1 `notice`.

`request` fields:

- `request_kind`: `permission`, `question`, `elicitation`, or another the harness names.
- `approval_kind`: the approval table's kind a permission is decided by: `command`, `file_change`, `permission`, `question` or `other`.
- `title`, `description?`, `subject?` (what the request is about, such as the tool call), `options?` (each `{ option_id, name, option_kind }`), `schema?` (a form to fill), `url?`.
- `blocking: true`, `deadline?` (when an answer window closes), `fallback?` (`{ actor: "preset", preset, answer }`, what the preset would answer).

`request_resolved` says `outcome` and, but for `cancelled`, `answer` and `by`:

| `outcome` | When | `by` |
|---|---|---|
| `answered` | A caller's answer through `request_answer` | `{ actor: "user" }` |
| `auto` | The preset answered at once (`requests: "preset"`, the default) | `{ actor: "preset", preset }` |
| `timed_out` | The answer window closed (`requests: { answer_ms }`); the preset's fallback is the answer | `{ actor: "preset", preset }` |
| `cancelled` | The turn was interrupted or ended, or the runner that raised it died | |
| `declined` | Reserved for an answer that refuses a request without an option | |

The thread's `requests` setting (`thread_create`) decides how long a request waits; `request_answer` answers it, and `thread_read` lists the requests a live runner can still answer. Exactly one answer resolves a request; a later one is `already_answered` (E12). An interrupt resolves every request still waiting `cancelled` (E13). A request still waiting reaches every new subscriber and `thread_read` (E11). An unanswered request is resolved when its window closes (E14), and the preset answers at once and says so (E15). Every approval a harness raises through the peer is a `request` before anything resolves it, under every preset (E23). `references/sdk.md` gives the calls' parameters and refusals.

**Spec only:** telling who answered apart: `request_answer` records every answer as `{ actor: "user" }`, so a person and an agent are not told apart (E24).

## 7. Hooks

**Spec only (#10):** hooks that observe or intercept a step before it runs, an intercept that does not answer by its deadline proceeding with a warning notice (E16), and a hook's `deny` stopping the step with its reason in the stream (E17).

## 8. Capabilities and degradation

Every driver's thread has vocabulary 2, whatever its harness tells: the one writer (`scripts/src/core/events/narrate.ts`) derives the entity events from vocabulary 1's and vocabulary 1's from the entity events. A harness that tells only text still gives a turn its `turn_started`, its answer as `message_chunk` and its `turn_ended` (E19). **Spec only:** a harness's capabilities listing the kinds it tells (E18), and a judged rule that no entity is made up from scraped text (E20); the terminal wire tells its answer only.

## 9. Replay, cursors and resuming

- A Link subscription's first value is `{ kind: "cursor", seq }`, the seq its events start after (E08).
- `events({ from_seq })` yields every line from that seq on, a turn that began and ended while the subscriber was away included (E10). `replay: true` yields the turns already ended; without `replay`, `from_turn` or `from_seq`, a stream starts with the turns still open.
- `thread_create({ session })` adopts one of an ACP agent's own sessions: its first runner loads it (v1 `session/load`, v2 `session/resume` from the start), the history the agent replays is written as vocabulary 2 events only (no line of vocabulary 1 and nothing in the turn's `failures`), and one `replay_complete` closes it (E09).

## 10. The thread graph

**Spec only (#10):** every thread a harness creates as a node of a graph with a `created` edge from its creator, and the combined state of a tree of threads (E22).

## 11. ACP mapping

The generic ACP wire (`scripts/src/wire/acp/updates.ts`) folds every `session/update` variant of the pinned schema to one kind, with `_meta` kept:

| `sessionUpdate` | Kind |
|---|---|
| `user_message_chunk`, `agent_message_chunk`, `agent_thought_chunk` | `message_chunk` with `role` `user`, `assistant`, `thought` |
| `tool_call`, `tool_call_update` | `tool_call` |
| `plan` (v1, the whole plan) | `plan` with `plan_id: "plan"` |
| `plan_update`, `plan_removed` | `plan`, `plan_removed` |
| `available_commands_update` | `commands` |
| `current_mode_update`, `config_option_update` | `config` (a mode is the `mode` option) |
| `session_info_update` | `info` |
| `usage_update` | `usage` (`used`, `size` as `context_used`, `context_size`) |
| `notice` | `notice` |
| `compaction_update`, `compaction_summary_chunk` | `compaction`, `compaction_chunk` |
| `subagent_update` | `subagent` |
| `session_message`, `session_message_chunk` | `peer_message`, `peer_message_chunk` |
| any other | `other`, kept whole |

On v1 the prompt's reply adds `usage` from its `usage` object and `state` `idle` with its stop reason.

On v2 (`scripts/src/wire/acp/updates-v2.ts`) the same folds apply, but for v1's `tool_call`, whole-plan `plan` and `current_mode_update`, which v2 does not send and which are kept as `other` if they come; v2 adds:

| `sessionUpdate` | Kind |
|---|---|
| `user_message`, `agent_message`, `agent_thought` | `message` with `role` `user`, `assistant`, `thought` |
| `state_update` | `state` |
| `tool_call_content_chunk` | `tool_call_chunk` |
| `terminal_update`, `terminal_output_chunk` | `terminal`, `terminal_chunk` |
| `replay_complete` | `replay_complete` |

## 12. Harness mapping

What each harness's own reader makes of what it reads, as the one writer turns it into vocabulary 2. A row marked **sample** is shown by the event sample `scripts/tests/fixtures/events/<name>.ndjson`: one recorded turn played through that driver's reader and the writer (`scripts/tests/support/event-samples.ts`, regenerated by `scripts/tools/event-samples.ts --write` and replayed by `scripts/tests/event-samples.test.ts`). The other rows the reader maps too, but the recorded turn had none.

<!-- mapping: claude-sdk -->
**Claude SDK** (`claude-sdk`, recording `claude-sdk-first`; the reader is `scripts/src/drivers/claude.ts`):

| Read | Kind | |
|---|---|---|
| an assistant message's `text` block | `message_chunk`, role `assistant` | sample |
| an assistant message's `thinking` block | `message_chunk`, role `thought` | |
| a `tool_use` block, then its `tool_result` | `tool_call`, `in_progress` then `completed` or `failed` | |
| `result` with usage and cost | `usage` | sample |
| `system` `init` naming the model | `notice` | sample |

<!-- mapping: codex-app-server -->
**Codex app-server** (`codex-app-server`, recording `codex-app-session`, its first turn; the reader is `scripts/src/drivers/codex-app/frames.ts`):

| Read | Kind | |
|---|---|---|
| `item/completed` of an `agentMessage` | `message_chunk`, role `assistant` | sample |
| `item/completed` of a `reasoning` item | `message_chunk`, role `thought` | |
| `item/started`, `item/completed` of a `commandExecution`, `fileChange` or `mcpToolCall` | `tool_call` | |
| `thread/tokenUsage/updated`, read at `turn/completed` | `usage` | sample |
| `error` | `notice` | |

<!-- mapping: omp -->
**omp** (`omp`, recording `omp-rpc-first`; the reader is `scripts/src/drivers/omp.ts`):

| Read | Kind | |
|---|---|---|
| `message_update` `text_delta` | `message_chunk`, role `assistant` | sample |
| `message_update` `thinking_delta` | `message_chunk`, role `thought` | |
| `tool_execution_start`, `tool_execution_end` | `tool_call` | |

omp reports usage in its session stats, which the turn's result carries rather than an event.

<!-- mapping: omo-rpc -->
**omo, and senpi or pi, in RPC mode** (`omo-rpc`, recording `omo-rpc-first`; the reader is `scripts/src/driver-kit/omo-rpc-frames.ts`):

| Read | Kind | |
|---|---|---|
| `message_update` `text_delta` | `message_chunk`, role `assistant` | sample |
| `message_update` `thinking_delta` | `message_chunk`, role `thought` | sample |
| `tool_execution_start`, `tool_execution_end` | `tool_call` | |
| the `get_session_stats` response | `usage` | sample |

<!-- mapping: acp-gemini -->
**The generic ACP wire, Gemini CLI's ACP mode** (`acp-gemini`, recording `gemini-acp-turn`; the reader is section 11):

| Read | Kind | |
|---|---|---|
| `agent_message_chunk` | `message_chunk`, role `assistant` | sample |
| `agent_thought_chunk` | `message_chunk`, role `thought` | sample |
| `tool_call`, `tool_call_update` | `tool_call` | sample |
| `usage_update` | `usage` | sample |
| `available_commands_update` | `commands` | sample |

<!-- mapping: acp-opencode -->
**The generic ACP wire, OpenCode's ACP mode** (`acp-opencode`, recording `opencode-acp-turn`):

| Read | Kind | |
|---|---|---|
| `agent_message_chunk` | `message_chunk`, role `assistant` | sample |
| `agent_thought_chunk` | `message_chunk`, role `thought` | sample |
| `tool_call`, `tool_call_update` | `tool_call` | sample |
| `usage_update` | `usage` | sample |

<!-- mapping: terminal -->
**The terminal wire** (`terminal`; there is no recording: the sample is the frames the terminal bridge, `scripts/src/bridges/hc-terminal.ts`, writes for one turn, read by `scripts/src/driver-kit/fap-frames.ts`):

| Read | Kind | |
|---|---|---|
| `assistant`, the answer read from the terminal when the turn settles | `message_chunk`, role `assistant` | sample |

The terminal wire tells nothing else: no tool call, no usage.

## 13. Conformance

The kit (`scripts/conformance.ts`, `runConformance` with `events: true`) runs the event clauses after the others; `scripts/src/conformance/events.ts` lists them. A clause for a part the host does not build reports `not_built` and names #10.

| Clause | Holds when | Runs |
|---|---|---|
| E01-SEQ | Every line has a `seq`, one more than the last, over both vocabularies and every runner | yes |
| E02-ENTITY | An upsert or a chunk for an unseen id creates the entity | spec only |
| E03-PATCH | An absent field keeps a value, `null` clears it, a value replaces it | spec only |
| E04-ORDER | An entity keeps the position of its first event | spec only |
| E05-TURN | Each turn's lines lie between its `turn_started` and its `turn_ended`, and none follows | yes |
| E06-IDLE | `state` is `idle` after the last `turn_ended` and `running` before the next turn | spec only |
| E07-UNKNOWN | Losing sight of the harness is `state` `unknown`, never a silent stall | spec only |
| E08-CURSOR | A subscription's first value is its cursor, and its first event follows it | yes |
| E09-REPLAY | An adopted session's history is written once and ends with `replay_complete` | yes, on ACP |
| E10-RESUME | `from_seq` yields every line after it, a turn that ran meanwhile included | yes |
| E11-PENDING | A request still waiting reaches every new subscriber and `thread_read` | yes |
| E12-ONCE | Exactly one answer resolves a request; a second is `already_answered` | yes |
| E13-CANCEL | An interrupt resolves a waiting request `cancelled` | yes |
| E14-DEADLINE | A request unanswered in its window is resolved `timed_out` by its fallback | yes |
| E15-PRESET | Under the preset a request is answered at once, `auto`, by the preset | yes |
| E16-HOOK | An intercept that does not answer in time proceeds with a warning | spec only |
| E17-DENY | A hook's `deny` stops the step and says why | spec only |
| E18-CAPS | A harness's capabilities list the kinds it tells | spec only |
| E19-DEGRADE | Any harness's turn has its lifecycle and its answer in vocabulary 2 | yes |
| E20-NOINVENT | No entity is made up from scraped text | spec only |
| E21-ACP | Every ACP `session/update` becomes its mapped kind with nothing lost | yes, on ACP |
| E22-GRAPH | Every thread a harness creates is in the graph with a `created` edge | spec only |
| E23-ASKED | Every approval is a `request` before anything resolves it, under every preset | yes |
| E24-ANSWERER | `request_resolved.by` names who answered, a person or an agent | spec only |
| E25-CAUSE | `turn_started` names what opened the turn | spec only |
| E26-INPUT | An accepted input names the message it became and its turn | spec only |
| E27-REST | An attachment declares how it learns of acceptance and of rest | spec only |

## 14. Not built

What the design in sisyphuslabs/omo-harness-skill#38 describes and this host does not build, tracked in #10, each with the clause that will judge it: the reduction rules of section 1 (E02 to E04), `state` from every harness (E06, E07), hooks (E16, E17), kinds in capabilities and a judged no-invention rule (E18, E20), the thread graph and combined state (E22), who answered a request (E24), a turn's cause, an input's message and an attachment's rest (E25 to E27), and fleet-scope events, which no clause judges yet.
