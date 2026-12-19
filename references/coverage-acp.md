ACP coverage: stable 198 rows, call 33, event 43, host 20, capability 54, face 48, planned 0, blank 0

Counts cover stable rows only. Verdicts describe the corresponding harness feature, not wire compatibility. `session/prompt` takes content blocks through `thread_send`, and a block other than text or a resource link reaches only a surface that lists its type; update variants and capability fields are classified separately.

A `capability` verdict names the FAP capability the ACP wire maps that field to (`served` or `display` for a field the host declares), as `src/wire/acp/capabilities.ts` lists it. A `face` verdict names a clause of the round-trip kit, `src/conformance/roundtrip.ts`. Proof names the conformance clauses that prove the row: `A01` to `A19` on the wire, `R01` to `R08` through the round trip. A clause arrives with the slice that builds its row, so a named clause may not run yet; `--strict` (P11) refuses a planned stable row, a proof that no kit exports, and a capability row proved by its read clause alone (`A03` for the agent's fields, `A02` for the client's), not by a clause that uses the field.

No row is planned in a slice now. A row a schema refresh adds may be, and only an unstable one (`--strict`), in one of three slices:

- `A3`: one generic ACP wire; the host answers files, terminals and requests as events

- `A4`: the new calls that fill the empty rows

- `A8`: an ACP agent face, proved by a round trip

Unstable rows may instead be deferred, and then name no proof:

- `U1`: MCP over ACP, a draft RFD for one MCP revision; a stdio MCP server already reaches every agent

- `U2`: `providers/*`, which carry model endpoints and header secrets and wait on sealed hand-over of secrets across a link

- `U3`: `session/archive` and `session/unarchive`; FAP has one archived state and `thread_close` owns it

- `U4`: `proxy/*`; proxy chains are an RFD, and the face is an agent, not a conductor

- `U5`: v1's `session/status`; it says whether the agent holds a session, not whether a turn ended, so only v2 recovers a cut turn through it

## v1

| Row | Stability | Verdict | Proof |
| --- | --- | --- | --- |
| `v1:AgentCapabilities:_meta` | stable | face `R01` | R01 |
| `v1:AgentCapabilities:auth` | stable | capability `account` | A03, A11 |
| `v1:AgentCapabilities:auth._meta` | stable | face `R01` | R01 |
| `v1:AgentCapabilities:auth.logout` | stable | capability `account.logout` | A03, A11 |
| `v1:AgentCapabilities:auth.logout._meta` | stable | face `R01` | R01 |
| `v1:AgentCapabilities:auth.status` | unstable | capability `account.status` | A03, A11 |
| `v1:AgentCapabilities:auth.status._meta` | unstable | face `R01` | R01 |
| `v1:AgentCapabilities:loadSession` | stable | capability `resume` | A03, A04 |
| `v1:AgentCapabilities:mcpCapabilities` | stable | capability `mcp` | A03, A12 |
| `v1:AgentCapabilities:mcpCapabilities._meta` | stable | face `R01` | R01 |
| `v1:AgentCapabilities:mcpCapabilities.acp` | unstable | planned `U1` | - |
| `v1:AgentCapabilities:mcpCapabilities.http` | stable | capability `mcp.http` | A03, A12 |
| `v1:AgentCapabilities:mcpCapabilities.sse` | stable | capability `mcp.sse` | A03, A12 |
| `v1:AgentCapabilities:promptCapabilities` | stable | capability `content` | A03, A05 |
| `v1:AgentCapabilities:promptCapabilities._meta` | stable | face `R01` | R01 |
| `v1:AgentCapabilities:promptCapabilities.audio` | stable | capability `content.audio` | A03, A05 |
| `v1:AgentCapabilities:promptCapabilities.embeddedContext` | stable | capability `content.resource` | A03, A05 |
| `v1:AgentCapabilities:promptCapabilities.image` | stable | capability `content.image` | A03, A05 |
| `v1:AgentCapabilities:providers` | unstable | planned `U2` | - |
| `v1:AgentCapabilities:providers._meta` | unstable | face `R01` | R01 |
| `v1:AgentCapabilities:sessionCapabilities` | stable | capability `sessions` | A03, A04 |
| `v1:AgentCapabilities:sessionCapabilities._meta` | stable | face `R01` | R01 |
| `v1:AgentCapabilities:sessionCapabilities.additionalDirectories` | stable | capability `add_dirs` | A03, A12 |
| `v1:AgentCapabilities:sessionCapabilities.additionalDirectories._meta` | stable | face `R01` | R01 |
| `v1:AgentCapabilities:sessionCapabilities.archive` | unstable | planned `U3` | - |
| `v1:AgentCapabilities:sessionCapabilities.archive._meta` | unstable | face `R01` | R01 |
| `v1:AgentCapabilities:sessionCapabilities.close` | stable | capability `close` | A03, A04 |
| `v1:AgentCapabilities:sessionCapabilities.close._meta` | stable | face `R01` | R01 |
| `v1:AgentCapabilities:sessionCapabilities.delete` | stable | capability `sessions.delete` | A03, A17 |
| `v1:AgentCapabilities:sessionCapabilities.delete._meta` | stable | face `R01` | R01 |
| `v1:AgentCapabilities:sessionCapabilities.fork` | unstable | capability `fork` | A03, A04 |
| `v1:AgentCapabilities:sessionCapabilities.fork._meta` | unstable | face `R01` | R01 |
| `v1:AgentCapabilities:sessionCapabilities.list` | stable | capability `sessions.list` | A03, A17 |
| `v1:AgentCapabilities:sessionCapabilities.list._meta` | stable | face `R01` | R01 |
| `v1:AgentCapabilities:sessionCapabilities.options` | unstable | capability `models` | A03, A14 |
| `v1:AgentCapabilities:sessionCapabilities.options._meta` | unstable | face `R01` | R01 |
| `v1:AgentCapabilities:sessionCapabilities.resume` | stable | capability `resume` | A03, A04 |
| `v1:AgentCapabilities:sessionCapabilities.resume._meta` | stable | face `R01` | R01 |
| `v1:AgentCapabilities:sessionCapabilities.status` | unstable | capability `recover` | A03, A15 |
| `v1:AgentCapabilities:sessionCapabilities.status._meta` | unstable | face `R01` | R01 |
| `v1:AgentCapabilities:sessionCapabilities.systemPrompt` | stable | capability `system_prompt` | A03, A12 |
| `v1:AgentCapabilities:sessionCapabilities.systemPrompt._meta` | stable | face `R01` | R01 |
| `v1:AgentCapabilities:sessionCapabilities.systemPrompt.mode` | stable | capability `system_prompt.modes` | A03, A12 |
| `v1:AgentCapabilities:sessionCapabilities.systemPrompt.mode._meta` | stable | face `R01` | R01 |
| `v1:AgentCapabilities:sessionCapabilities.systemPrompt.mode.override` | stable | capability `system_prompt.override` | A03, A12 |
| `v1:AgentCapabilities:sessionCapabilities.systemPrompt.mode.override._meta` | stable | face `R01` | R01 |
| `v1:AgentCapabilities:sessionCapabilities.title` | unstable | capability `rename` | A03, A14 |
| `v1:AgentCapabilities:sessionCapabilities.title._meta` | unstable | face `R01` | R01 |
| `v1:ClientCapabilities:_meta` | stable | face `R01` | R01 |
| `v1:ClientCapabilities:auth` | stable | capability `served` | A02, A11 |
| `v1:ClientCapabilities:auth._meta` | stable | face `R01` | R01 |
| `v1:ClientCapabilities:auth.terminal` | stable | capability `served` | A02, A11 |
| `v1:ClientCapabilities:elicitation` | stable | capability `served` | A02, A10 |
| `v1:ClientCapabilities:elicitation._meta` | stable | face `R01` | R01 |
| `v1:ClientCapabilities:elicitation.form` | stable | capability `served` | A02, A10 |
| `v1:ClientCapabilities:elicitation.form._meta` | stable | face `R01` | R01 |
| `v1:ClientCapabilities:elicitation.url` | stable | capability `served` | A02, A10 |
| `v1:ClientCapabilities:elicitation.url._meta` | stable | face `R01` | R01 |
| `v1:ClientCapabilities:fs` | stable | capability `served` | A02, A08 |
| `v1:ClientCapabilities:fs._meta` | stable | face `R01` | R01 |
| `v1:ClientCapabilities:fs.readTextFile` | stable | capability `served` | A02, A08 |
| `v1:ClientCapabilities:fs.writeTextFile` | stable | capability `served` | A02, A08 |
| `v1:ClientCapabilities:plan` | stable | capability `display` | A02, A06 |
| `v1:ClientCapabilities:plan._meta` | stable | face `R01` | R01 |
| `v1:ClientCapabilities:session` | stable | capability `display` | A02, A06 |
| `v1:ClientCapabilities:session._meta` | stable | face `R01` | R01 |
| `v1:ClientCapabilities:session.compaction` | stable | capability `display` | A02, A06 |
| `v1:ClientCapabilities:session.configOptions` | stable | capability `display` | A02, A14 |
| `v1:ClientCapabilities:session.configOptions._meta` | stable | face `R01` | R01 |
| `v1:ClientCapabilities:session.configOptions.boolean` | stable | capability `display` | A02, A14 |
| `v1:ClientCapabilities:session.configOptions.boolean._meta` | stable | face `R01` | R01 |
| `v1:ClientCapabilities:session.cursors` | unstable | capability `display` | A02, A06 |
| `v1:ClientCapabilities:session.notices` | stable | capability `display` | A02, A06 |
| `v1:ClientCapabilities:session.promptSuggestions` | unstable | capability `display` | A02, A06 |
| `v1:ClientCapabilities:session.promptSuggestions._meta` | unstable | face `R01` | R01 |
| `v1:ClientCapabilities:session.promptSuggestions.audio` | unstable | capability `display` | A02, A06 |
| `v1:ClientCapabilities:session.promptSuggestions.audio._meta` | unstable | face `R01` | R01 |
| `v1:ClientCapabilities:session.promptSuggestions.embeddedContext` | unstable | capability `display` | A02, A06 |
| `v1:ClientCapabilities:session.promptSuggestions.embeddedContext._meta` | unstable | face `R01` | R01 |
| `v1:ClientCapabilities:session.promptSuggestions.image` | unstable | capability `display` | A02, A06 |
| `v1:ClientCapabilities:session.promptSuggestions.image._meta` | unstable | face `R01` | R01 |
| `v1:ClientCapabilities:subagents` | stable | capability `display` | A02, A06 |
| `v1:ClientCapabilities:subagents._meta` | stable | face `R01` | R01 |
| `v1:ClientCapabilities:terminal` | stable | capability `served` | A02, A09 |
| `v1:ContentBlock:audio` | stable | call `thread_send` | A05, R03 |
| `v1:ContentBlock:image` | stable | call `thread_send` | A05, R03 |
| `v1:ContentBlock:resource` | stable | call `thread_send` | A05, R03 |
| `v1:ContentBlock:resource_link` | stable | call `thread_send` | A05, R03 |
| `v1:ContentBlock:text` | stable | call `thread_send` | A05 |
| `v1:SessionUpdate:agent_message_chunk` | stable | event `message_chunk` | A06, R02 |
| `v1:SessionUpdate:agent_thought_chunk` | stable | event `message_chunk` | A06, R02 |
| `v1:SessionUpdate:available_commands_update` | stable | event `commands` | A06, R02 |
| `v1:SessionUpdate:compaction_summary_chunk` | stable | event `compaction_chunk` | A06, R02 |
| `v1:SessionUpdate:compaction_update` | stable | event `compaction` | A06, R02 |
| `v1:SessionUpdate:config_option_update` | stable | event `config` | A06, R02 |
| `v1:SessionUpdate:current_mode_update` | stable | event `config` | A06, R02 |
| `v1:SessionUpdate:cursor_update` | unstable | event `other` | A06, R02 |
| `v1:SessionUpdate:notice` | stable | event `notice` | A06, R02 |
| `v1:SessionUpdate:plan` | stable | event `plan` | A06, R02 |
| `v1:SessionUpdate:plan_removed` | stable | event `plan_removed` | A06, R02 |
| `v1:SessionUpdate:plan_update` | stable | event `plan` | A06, R02 |
| `v1:SessionUpdate:prompt_suggestions_update` | unstable | event `other` | A06, R02 |
| `v1:SessionUpdate:session_info_update` | stable | event `info` | A06, R02 |
| `v1:SessionUpdate:session_message` | stable | event `peer_message` | A06, R02 |
| `v1:SessionUpdate:session_message_chunk` | stable | event `peer_message_chunk` | A06, R02 |
| `v1:SessionUpdate:subagent_update` | stable | event `subagent` | A06, R02 |
| `v1:SessionUpdate:tool_call` | stable | event `tool_call` | A06, R02 |
| `v1:SessionUpdate:tool_call_update` | stable | event `tool_call` | A06, R02 |
| `v1:SessionUpdate:usage_update` | stable | event `usage` | A06, R02 |
| `v1:SessionUpdate:user_message_chunk` | stable | event `message_chunk` | A06, R02 |
| `v1:agent:auth/status` | unstable | call `harnesses` | A11 |
| `v1:agent:authenticate` | stable | call `account_login` | A11 |
| `v1:agent:initialize` | stable | call `harnesses` | A01 |
| `v1:agent:logout` | stable | call `account_logout` | A11 |
| `v1:agent:mcp/message` | unstable | planned `U1` | - |
| `v1:agent:providers/disable` | unstable | planned `U2` | - |
| `v1:agent:providers/list` | unstable | planned `U2` | - |
| `v1:agent:providers/set` | unstable | planned `U2` | - |
| `v1:agent:session/archive` | unstable | planned `U3` | - |
| `v1:agent:session/cancel` | stable | call `thread_interrupt` | A13 |
| `v1:agent:session/close` | stable | call `thread_close` | A04 |
| `v1:agent:session/delete` | stable | call `session_delete` | A17 |
| `v1:agent:session/fork` | unstable | call `thread_create` | A04 |
| `v1:agent:session/list` | stable | call `sessions` | A17 |
| `v1:agent:session/load` | stable | host `src/wire/acp/session.ts` | A04 |
| `v1:agent:session/new` | stable | call `thread_create` | A04 |
| `v1:agent:session/options` | unstable | call `models` | A14 |
| `v1:agent:session/prompt` | stable | call `thread_send` | A05 |
| `v1:agent:session/resume` | stable | host `src/wire/acp/session.ts` | A04 |
| `v1:agent:session/set_config_option` | stable | call `thread_config_set` | A14 |
| `v1:agent:session/set_mode` | stable | call `thread_config_set` | A14 |
| `v1:agent:session/set_title` | unstable | call `thread_rename` | A14 |
| `v1:agent:session/status` | unstable | planned `U5` | - |
| `v1:agent:session/unarchive` | unstable | planned `U3` | - |
| `v1:client:auth/status_update` | unstable | host `src/wire/acp/auth.ts` | A11 |
| `v1:client:elicitation/complete` | stable | host `src/wire/acp/elicitation.ts` | A10 |
| `v1:client:elicitation/create` | stable | host `src/wire/acp/elicitation.ts` | A10 |
| `v1:client:fs/read_text_file` | stable | host `src/wire/acp/fs.ts` | A08 |
| `v1:client:fs/write_text_file` | stable | host `src/wire/acp/fs.ts` | A08 |
| `v1:client:mcp/message` | unstable | planned `U1` | - |
| `v1:client:session/request_permission` | stable | host `src/wire/acp/permission.ts` | A07 |
| `v1:client:session/update` | stable | host `src/wire/acp/updates.ts` | A06 |
| `v1:client:terminal/create` | stable | host `src/wire/acp/terminal.ts` | A09 |
| `v1:client:terminal/kill` | stable | host `src/wire/acp/terminal.ts` | A09 |
| `v1:client:terminal/output` | stable | host `src/wire/acp/terminal.ts` | A09 |
| `v1:client:terminal/release` | stable | host `src/wire/acp/terminal.ts` | A09 |
| `v1:client:terminal/wait_for_exit` | stable | host `src/wire/acp/terminal.ts` | A09 |
| `v1:protocol:$/cancel_request` | stable | host `src/wire/acp/jsonrpc.ts` | A13 |
| `v1:proxy:proxy/initialize` | unstable | planned `U4` | - |
| `v1:proxy:proxy/successor` | unstable | planned `U4` | - |

## v2

| Row | Stability | Verdict | Proof |
| --- | --- | --- | --- |
| `v2:AgentCapabilities:_meta` | stable | face `R01` | R01 |
| `v2:AgentCapabilities:auth` | stable | capability `account` | A03, A11 |
| `v2:AgentCapabilities:auth._meta` | stable | face `R01` | R01 |
| `v2:AgentCapabilities:auth.status` | unstable | capability `account.status` | A03, A11 |
| `v2:AgentCapabilities:auth.status._meta` | unstable | face `R01` | R01 |
| `v2:AgentCapabilities:providers` | unstable | planned `U2` | - |
| `v2:AgentCapabilities:providers._meta` | unstable | face `R01` | R01 |
| `v2:AgentCapabilities:session` | stable | capability `sessions` | A03, A04 |
| `v2:AgentCapabilities:session._meta` | stable | face `R01` | R01 |
| `v2:AgentCapabilities:session.additionalDirectories` | stable | capability `add_dirs` | A03, A12 |
| `v2:AgentCapabilities:session.additionalDirectories._meta` | stable | face `R01` | R01 |
| `v2:AgentCapabilities:session.archive` | unstable | planned `U3` | - |
| `v2:AgentCapabilities:session.archive._meta` | unstable | face `R01` | R01 |
| `v2:AgentCapabilities:session.delete` | stable | capability `sessions.delete` | A03, A17 |
| `v2:AgentCapabilities:session.delete._meta` | stable | face `R01` | R01 |
| `v2:AgentCapabilities:session.fork` | unstable | capability `fork` | A03, A04 |
| `v2:AgentCapabilities:session.fork._meta` | unstable | face `R01` | R01 |
| `v2:AgentCapabilities:session.mcp` | stable | capability `mcp` | A03, A12 |
| `v2:AgentCapabilities:session.mcp._meta` | stable | face `R01` | R01 |
| `v2:AgentCapabilities:session.mcp.acp` | unstable | planned `U1` | - |
| `v2:AgentCapabilities:session.mcp.acp._meta` | unstable | face `R01` | R01 |
| `v2:AgentCapabilities:session.mcp.http` | stable | capability `mcp.http` | A03, A12 |
| `v2:AgentCapabilities:session.mcp.http._meta` | stable | face `R01` | R01 |
| `v2:AgentCapabilities:session.mcp.stdio` | stable | capability `mcp.stdio` | A03, A12 |
| `v2:AgentCapabilities:session.mcp.stdio._meta` | stable | face `R01` | R01 |
| `v2:AgentCapabilities:session.options` | unstable | capability `models` | A03, A14 |
| `v2:AgentCapabilities:session.options._meta` | unstable | face `R01` | R01 |
| `v2:AgentCapabilities:session.prompt` | stable | capability `content` | A03, A05 |
| `v2:AgentCapabilities:session.prompt._meta` | stable | face `R01` | R01 |
| `v2:AgentCapabilities:session.prompt.audio` | stable | capability `content.audio` | A03, A05 |
| `v2:AgentCapabilities:session.prompt.audio._meta` | stable | face `R01` | R01 |
| `v2:AgentCapabilities:session.prompt.embeddedContext` | stable | capability `content.resource` | A03, A05 |
| `v2:AgentCapabilities:session.prompt.embeddedContext._meta` | stable | face `R01` | R01 |
| `v2:AgentCapabilities:session.prompt.image` | stable | capability `content.image` | A03, A05 |
| `v2:AgentCapabilities:session.prompt.image._meta` | stable | face `R01` | R01 |
| `v2:AgentCapabilities:session.prompt.skill` | unstable | capability `content.skill` | A03, A05 |
| `v2:AgentCapabilities:session.prompt.skill._meta` | unstable | face `R01` | R01 |
| `v2:AgentCapabilities:session.prompt.skill.inline` | unstable | capability `content.skill.inline` | A03, A05 |
| `v2:AgentCapabilities:session.prompt.skill.inline._meta` | unstable | face `R01` | R01 |
| `v2:AgentCapabilities:session.status` | unstable | capability `recover` | A03, A15 |
| `v2:AgentCapabilities:session.status._meta` | unstable | face `R01` | R01 |
| `v2:AgentCapabilities:session.systemPrompt` | stable | capability `system_prompt` | A03, A12 |
| `v2:AgentCapabilities:session.systemPrompt._meta` | stable | face `R01` | R01 |
| `v2:AgentCapabilities:session.systemPrompt.mode` | stable | capability `system_prompt.modes` | A03, A12 |
| `v2:AgentCapabilities:session.systemPrompt.mode._meta` | stable | face `R01` | R01 |
| `v2:AgentCapabilities:session.systemPrompt.mode.override` | stable | capability `system_prompt.override` | A03, A12 |
| `v2:AgentCapabilities:session.systemPrompt.mode.override._meta` | stable | face `R01` | R01 |
| `v2:AgentCapabilities:session.title` | unstable | capability `rename` | A03, A14 |
| `v2:AgentCapabilities:session.title._meta` | unstable | face `R01` | R01 |
| `v2:ClientCapabilities:_meta` | stable | face `R01` | R01 |
| `v2:ClientCapabilities:auth` | stable | capability `served` | A02, A11 |
| `v2:ClientCapabilities:auth._meta` | stable | face `R01` | R01 |
| `v2:ClientCapabilities:auth.terminal` | stable | capability `served` | A02, A11 |
| `v2:ClientCapabilities:auth.terminal._meta` | stable | face `R01` | R01 |
| `v2:ClientCapabilities:elicitation` | stable | capability `served` | A02, A10 |
| `v2:ClientCapabilities:elicitation._meta` | stable | face `R01` | R01 |
| `v2:ClientCapabilities:elicitation.form` | stable | capability `served` | A02, A10 |
| `v2:ClientCapabilities:elicitation.form._meta` | stable | face `R01` | R01 |
| `v2:ClientCapabilities:elicitation.url` | stable | capability `served` | A02, A10 |
| `v2:ClientCapabilities:elicitation.url._meta` | stable | face `R01` | R01 |
| `v2:ClientCapabilities:session` | unstable | capability `display` | A02, A06 |
| `v2:ClientCapabilities:session._meta` | unstable | face `R01` | R01 |
| `v2:ClientCapabilities:session.commands` | unstable | capability `display` | A02, A06 |
| `v2:ClientCapabilities:session.commands._meta` | unstable | face `R01` | R01 |
| `v2:ClientCapabilities:session.commands.skill` | unstable | capability `display` | A02, A06 |
| `v2:ClientCapabilities:session.commands.skill._meta` | unstable | face `R01` | R01 |
| `v2:ClientCapabilities:session.promptSuggestions` | unstable | capability `display` | A02, A06 |
| `v2:ClientCapabilities:session.promptSuggestions._meta` | unstable | face `R01` | R01 |
| `v2:ClientCapabilities:session.promptSuggestions.audio` | unstable | capability `display` | A02, A06 |
| `v2:ClientCapabilities:session.promptSuggestions.audio._meta` | unstable | face `R01` | R01 |
| `v2:ClientCapabilities:session.promptSuggestions.embeddedContext` | unstable | capability `display` | A02, A06 |
| `v2:ClientCapabilities:session.promptSuggestions.embeddedContext._meta` | unstable | face `R01` | R01 |
| `v2:ClientCapabilities:session.promptSuggestions.image` | unstable | capability `display` | A02, A06 |
| `v2:ClientCapabilities:session.promptSuggestions.image._meta` | unstable | face `R01` | R01 |
| `v2:ContentBlock:audio` | stable | call `thread_send` | A05, R03 |
| `v2:ContentBlock:image` | stable | call `thread_send` | A05, R03 |
| `v2:ContentBlock:other` | stable | face `R03` | R03 |
| `v2:ContentBlock:resource` | stable | call `thread_send` | A05, R03 |
| `v2:ContentBlock:resource_link` | stable | call `thread_send` | A05, R03 |
| `v2:ContentBlock:skill` | unstable | call `thread_send` | A05 |
| `v2:ContentBlock:text` | stable | call `thread_send` | A05 |
| `v2:SessionUpdate:agent_message` | stable | event `message` | A06, R02 |
| `v2:SessionUpdate:agent_message_chunk` | stable | event `message_chunk` | A06, R02 |
| `v2:SessionUpdate:agent_thought` | stable | event `message` | A06, R02 |
| `v2:SessionUpdate:agent_thought_chunk` | stable | event `message_chunk` | A06, R02 |
| `v2:SessionUpdate:available_commands_update` | stable | event `commands` | A06, R02 |
| `v2:SessionUpdate:compaction_summary_chunk` | stable | event `compaction_chunk` | A06, R02 |
| `v2:SessionUpdate:compaction_update` | stable | event `compaction` | A06, R02 |
| `v2:SessionUpdate:config_option_update` | stable | event `config` | A06, R02 |
| `v2:SessionUpdate:cursor_update` | unstable | event `other` | A06, R02 |
| `v2:SessionUpdate:notice` | stable | event `notice` | A06, R02 |
| `v2:SessionUpdate:other` | stable | face `R02` | R02 |
| `v2:SessionUpdate:plan_removed` | stable | event `plan_removed` | A06, R02 |
| `v2:SessionUpdate:plan_update` | stable | event `plan` | A06, R02 |
| `v2:SessionUpdate:prompt_suggestions_update` | unstable | event `other` | A06, R02 |
| `v2:SessionUpdate:replay_complete` | stable | event `replay_complete` | A06, R02 |
| `v2:SessionUpdate:session_info_update` | stable | event `info` | A06, R02 |
| `v2:SessionUpdate:session_message` | stable | event `peer_message` | A06, R02 |
| `v2:SessionUpdate:session_message_chunk` | stable | event `peer_message_chunk` | A06, R02 |
| `v2:SessionUpdate:state_update` | stable | event `state` | A06, R02 |
| `v2:SessionUpdate:subagent_update` | stable | event `subagent` | A06, R02 |
| `v2:SessionUpdate:terminal_output_chunk` | stable | event `terminal_chunk` | A06, R02 |
| `v2:SessionUpdate:terminal_update` | stable | event `terminal` | A06, R02 |
| `v2:SessionUpdate:tool_call_content_chunk` | stable | event `tool_call_chunk` | A06, R02 |
| `v2:SessionUpdate:tool_call_update` | stable | event `tool_call` | A06, R02 |
| `v2:SessionUpdate:usage_update` | stable | event `usage` | A06, R02 |
| `v2:SessionUpdate:user_message` | stable | event `message` | A06, R02 |
| `v2:SessionUpdate:user_message_chunk` | stable | event `message_chunk` | A06, R02 |
| `v2:agent:auth/login` | stable | call `account_login` | A11 |
| `v2:agent:auth/logout` | stable | call `account_logout` | A11 |
| `v2:agent:auth/status` | unstable | call `harnesses` | A11 |
| `v2:agent:initialize` | stable | call `harnesses` | A01 |
| `v2:agent:mcp/message` | unstable | planned `U1` | - |
| `v2:agent:providers/disable` | unstable | planned `U2` | - |
| `v2:agent:providers/list` | unstable | planned `U2` | - |
| `v2:agent:providers/set` | unstable | planned `U2` | - |
| `v2:agent:session/archive` | unstable | planned `U3` | - |
| `v2:agent:session/cancel` | stable | call `thread_interrupt` | A13 |
| `v2:agent:session/close` | stable | call `thread_close` | A04 |
| `v2:agent:session/delete` | stable | call `session_delete` | A17 |
| `v2:agent:session/fork` | unstable | call `thread_create` | A04 |
| `v2:agent:session/list` | stable | call `sessions` | A17 |
| `v2:agent:session/new` | stable | call `thread_create` | A04 |
| `v2:agent:session/options` | unstable | call `models` | A14 |
| `v2:agent:session/prompt` | stable | call `thread_send` | A05 |
| `v2:agent:session/resume` | stable | host `src/wire/acp/session.ts` | A04 |
| `v2:agent:session/set_config_option` | stable | call `thread_config_set` | A14 |
| `v2:agent:session/set_title` | unstable | call `thread_rename` | A14 |
| `v2:agent:session/status` | unstable | host `src/wire/acp/recover.ts` | A15 |
| `v2:agent:session/unarchive` | unstable | planned `U3` | - |
| `v2:agent:terminal/cancel` | stable | call `entity_cancel` | A16 |
| `v2:agent:tool_call/cancel` | stable | call `entity_cancel` | A16 |
| `v2:client:auth/status_update` | unstable | host `src/wire/acp/auth.ts` | A11 |
| `v2:client:elicitation/complete` | stable | host `src/wire/acp/elicitation.ts` | A10 |
| `v2:client:elicitation/create` | stable | host `src/wire/acp/elicitation.ts` | A10 |
| `v2:client:mcp/message` | unstable | planned `U1` | - |
| `v2:client:session/request_permission` | stable | host `src/wire/acp/permission.ts` | A07 |
| `v2:client:session/update` | stable | host `src/wire/acp/updates.ts` | A06 |
| `v2:protocol:$/cancel_request` | stable | host `src/wire/acp/jsonrpc.ts` | A13 |
| `v2:proxy:proxy/initialize` | unstable | planned `U4` | - |
| `v2:proxy:proxy/successor` | unstable | planned `U4` | - |
