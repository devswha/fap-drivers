// Entries are explicit: refreshing the schema must never classify a new row by default.
export type Verdict = `${"planned" | "call" | "host" | "event" | "capability" | "face"} ${string}`;
export const verdicts = new Map<string, Verdict>();
function classify(target: Verdict, prefix: string, names: string) {
  for (const name of names.trim().split(/\s+/)) verdicts.set(`${prefix}:${name}`, target);
}
classify("call harnesses", "v1:agent", `initialize`);
classify("call thread_close", "v1:agent", `session/close`);
classify("call thread_create", "v1:agent", `session/fork session/new`);
classify("call thread_interrupt", "v1:agent", `session/cancel`);
classify("call thread_rename", "v1:agent", `session/set_title`);
classify("call thread_send", "v1:agent", `session/prompt`);
classify("host src/wire/acp/session.ts", "v1:agent", `session/load session/resume`);
classify("call harnesses", "v1:agent", `auth/status`);
classify("planned U5", "v1:agent", `session/status`);
classify("call account_login", "v1:agent", `authenticate`);
classify("call account_logout", "v1:agent", `logout`);
classify("call models", "v1:agent", `session/options`);
classify("call session_delete", "v1:agent", `session/delete`);
classify("call sessions", "v1:agent", `session/list`);
classify("call thread_config_set", "v1:agent", `session/set_config_option session/set_mode`);
classify("planned U1", "v1:agent", `mcp/message`);
classify("planned U2", "v1:agent", `providers/disable providers/list providers/set`);
classify("planned U3", "v1:agent", `session/archive session/unarchive`);
classify("host src/wire/acp/permission.ts", "v1:client", `session/request_permission`);
classify("host src/wire/acp/updates.ts", "v1:client", `session/update`);
classify("host src/wire/acp/auth.ts", "v1:client", `auth/status_update`);
classify(
  "host src/wire/acp/elicitation.ts",
  "v1:client",
  `elicitation/complete elicitation/create`,
);
classify("host src/wire/acp/fs.ts", "v1:client", `fs/read_text_file fs/write_text_file`);
classify(
  "host src/wire/acp/terminal.ts",
  "v1:client",
  `terminal/create terminal/kill terminal/output terminal/release terminal/wait_for_exit`,
);
classify("planned U1", "v1:client", `mcp/message`);
classify("host src/wire/acp/jsonrpc.ts", "v1:protocol", `$/cancel_request`);
classify("planned U4", "v1:proxy", `proxy/initialize proxy/successor`);
classify(
  "event message_chunk",
  "v1:SessionUpdate",
  `agent_message_chunk agent_thought_chunk user_message_chunk`,
);
classify("event tool_call", "v1:SessionUpdate", `tool_call tool_call_update`);
classify("event commands", "v1:SessionUpdate", `available_commands_update`);
classify("event compaction_chunk", "v1:SessionUpdate", `compaction_summary_chunk`);
classify("event compaction", "v1:SessionUpdate", `compaction_update`);
classify("event config", "v1:SessionUpdate", `config_option_update current_mode_update`);
classify("event notice", "v1:SessionUpdate", `notice`);
classify("event plan", "v1:SessionUpdate", `plan plan_update`);
classify("event plan_removed", "v1:SessionUpdate", `plan_removed`);
classify("event info", "v1:SessionUpdate", `session_info_update`);
classify("event peer_message", "v1:SessionUpdate", `session_message`);
classify("event peer_message_chunk", "v1:SessionUpdate", `session_message_chunk`);
classify("event subagent", "v1:SessionUpdate", `subagent_update`);
classify("event usage", "v1:SessionUpdate", `usage_update`);
classify("event other", "v1:SessionUpdate", `cursor_update prompt_suggestions_update`);
classify("call thread_send", "v1:ContentBlock", `audio image resource resource_link text`);
classify(
  "capability add_dirs",
  "v1:AgentCapabilities",
  `sessionCapabilities.additionalDirectories`,
);
classify("capability account", "v1:AgentCapabilities", `auth`);
classify("capability account.logout", "v1:AgentCapabilities", `auth.logout`);
classify("capability account.status", "v1:AgentCapabilities", `auth.status`);
classify("capability close", "v1:AgentCapabilities", `sessionCapabilities.close`);
classify("capability content", "v1:AgentCapabilities", `promptCapabilities`);
classify("capability content.audio", "v1:AgentCapabilities", `promptCapabilities.audio`);
classify("capability content.image", "v1:AgentCapabilities", `promptCapabilities.image`);
classify(
  "capability content.resource",
  "v1:AgentCapabilities",
  `promptCapabilities.embeddedContext`,
);
classify("capability fork", "v1:AgentCapabilities", `sessionCapabilities.fork`);
classify("capability mcp", "v1:AgentCapabilities", `mcpCapabilities`);
classify("capability mcp.http", "v1:AgentCapabilities", `mcpCapabilities.http`);
classify("capability mcp.sse", "v1:AgentCapabilities", `mcpCapabilities.sse`);
classify("capability models", "v1:AgentCapabilities", `sessionCapabilities.options`);
classify("capability recover", "v1:AgentCapabilities", `sessionCapabilities.status`);
classify("capability rename", "v1:AgentCapabilities", `sessionCapabilities.title`);
classify("capability resume", "v1:AgentCapabilities", `loadSession sessionCapabilities.resume`);
classify("capability sessions", "v1:AgentCapabilities", `sessionCapabilities`);
classify("capability sessions.delete", "v1:AgentCapabilities", `sessionCapabilities.delete`);
classify("capability sessions.list", "v1:AgentCapabilities", `sessionCapabilities.list`);
classify("capability system_prompt", "v1:AgentCapabilities", `sessionCapabilities.systemPrompt`);
classify(
  "capability system_prompt.modes",
  "v1:AgentCapabilities",
  `sessionCapabilities.systemPrompt.mode`,
);
classify(
  "capability system_prompt.override",
  "v1:AgentCapabilities",
  `sessionCapabilities.systemPrompt.mode.override`,
);
classify(
  "face R01",
  "v1:AgentCapabilities",
  `_meta auth._meta auth.logout._meta auth.status._meta mcpCapabilities._meta
promptCapabilities._meta providers._meta sessionCapabilities._meta
sessionCapabilities.additionalDirectories._meta sessionCapabilities.archive._meta
sessionCapabilities.close._meta sessionCapabilities.delete._meta sessionCapabilities.fork._meta
sessionCapabilities.list._meta sessionCapabilities.options._meta
sessionCapabilities.resume._meta sessionCapabilities.status._meta
sessionCapabilities.systemPrompt._meta sessionCapabilities.systemPrompt.mode._meta
sessionCapabilities.systemPrompt.mode.override._meta sessionCapabilities.title._meta`,
);
classify("planned U1", "v1:AgentCapabilities", `mcpCapabilities.acp`);
classify("planned U2", "v1:AgentCapabilities", `providers`);
classify("planned U3", "v1:AgentCapabilities", `sessionCapabilities.archive`);
classify(
  "capability display",
  "v1:ClientCapabilities",
  `plan session session.compaction session.configOptions session.configOptions.boolean
session.cursors session.notices session.promptSuggestions session.promptSuggestions.audio
session.promptSuggestions.embeddedContext session.promptSuggestions.image subagents`,
);
classify(
  "capability served",
  "v1:ClientCapabilities",
  `auth auth.terminal elicitation elicitation.form elicitation.url fs fs.readTextFile
fs.writeTextFile terminal`,
);
classify(
  "face R01",
  "v1:ClientCapabilities",
  `_meta auth._meta elicitation._meta elicitation.form._meta elicitation.url._meta fs._meta
plan._meta session._meta session.configOptions._meta session.configOptions.boolean._meta
session.promptSuggestions._meta session.promptSuggestions.audio._meta
session.promptSuggestions.embeddedContext._meta session.promptSuggestions.image._meta
subagents._meta`,
);
classify("call harnesses", "v2:agent", `initialize`);
classify("call thread_close", "v2:agent", `session/close`);
classify("call thread_create", "v2:agent", `session/fork session/new`);
classify("call thread_interrupt", "v2:agent", `session/cancel`);
classify("call thread_rename", "v2:agent", `session/set_title`);
classify("call thread_send", "v2:agent", `session/prompt`);
classify("host src/wire/acp/session.ts", "v2:agent", `session/resume`);
classify("host src/wire/acp/recover.ts", "v2:agent", `session/status`);
classify("call harnesses", "v2:agent", `auth/status`);
classify("call account_login", "v2:agent", `auth/login`);
classify("call account_logout", "v2:agent", `auth/logout`);
classify("call models", "v2:agent", `session/options`);
classify("call session_delete", "v2:agent", `session/delete`);
classify("call sessions", "v2:agent", `session/list`);
classify("call thread_config_set", "v2:agent", `session/set_config_option`);
classify("call entity_cancel", "v2:agent", `terminal/cancel tool_call/cancel`);
classify("planned U1", "v2:agent", `mcp/message`);
classify("planned U2", "v2:agent", `providers/disable providers/list providers/set`);
classify("planned U3", "v2:agent", `session/archive session/unarchive`);
classify("host src/wire/acp/permission.ts", "v2:client", `session/request_permission`);
classify("host src/wire/acp/updates.ts", "v2:client", `session/update`);
classify("host src/wire/acp/auth.ts", "v2:client", `auth/status_update`);
classify(
  "host src/wire/acp/elicitation.ts",
  "v2:client",
  `elicitation/complete elicitation/create`,
);
classify("planned U1", "v2:client", `mcp/message`);
classify("host src/wire/acp/jsonrpc.ts", "v2:protocol", `$/cancel_request`);
classify("planned U4", "v2:proxy", `proxy/initialize proxy/successor`);
classify(
  "event message_chunk",
  "v2:SessionUpdate",
  `agent_message_chunk agent_thought_chunk user_message_chunk`,
);
classify("event message", "v2:SessionUpdate", `agent_message agent_thought user_message`);
classify("event state", "v2:SessionUpdate", `state_update`);
classify("event tool_call", "v2:SessionUpdate", `tool_call_update`);
classify("event tool_call_chunk", "v2:SessionUpdate", `tool_call_content_chunk`);
classify("event terminal", "v2:SessionUpdate", `terminal_update`);
classify("event terminal_chunk", "v2:SessionUpdate", `terminal_output_chunk`);
classify("event commands", "v2:SessionUpdate", `available_commands_update`);
classify("event compaction_chunk", "v2:SessionUpdate", `compaction_summary_chunk`);
classify("event compaction", "v2:SessionUpdate", `compaction_update`);
classify("event config", "v2:SessionUpdate", `config_option_update`);
classify("event notice", "v2:SessionUpdate", `notice`);
classify("event plan", "v2:SessionUpdate", `plan_update`);
classify("event plan_removed", "v2:SessionUpdate", `plan_removed`);
classify("event replay_complete", "v2:SessionUpdate", `replay_complete`);
classify("event info", "v2:SessionUpdate", `session_info_update`);
classify("event peer_message", "v2:SessionUpdate", `session_message`);
classify("event peer_message_chunk", "v2:SessionUpdate", `session_message_chunk`);
classify("event subagent", "v2:SessionUpdate", `subagent_update`);
classify("event usage", "v2:SessionUpdate", `usage_update`);
classify("event other", "v2:SessionUpdate", `cursor_update prompt_suggestions_update`);
classify("face R02", "v2:SessionUpdate", `other`);
classify("call thread_send", "v2:ContentBlock", `audio image resource resource_link text`);
classify("call thread_send", "v2:ContentBlock", `skill`);
classify("face R03", "v2:ContentBlock", `other`);
classify("capability account", "v2:AgentCapabilities", `auth`);
classify("capability account.status", "v2:AgentCapabilities", `auth.status`);
classify("capability add_dirs", "v2:AgentCapabilities", `session.additionalDirectories`);
classify("capability content", "v2:AgentCapabilities", `session.prompt`);
classify("capability content.audio", "v2:AgentCapabilities", `session.prompt.audio`);
classify("capability content.image", "v2:AgentCapabilities", `session.prompt.image`);
classify("capability content.resource", "v2:AgentCapabilities", `session.prompt.embeddedContext`);
classify("capability content.skill", "v2:AgentCapabilities", `session.prompt.skill`);
classify("capability content.skill.inline", "v2:AgentCapabilities", `session.prompt.skill.inline`);
classify("capability fork", "v2:AgentCapabilities", `session.fork`);
classify("capability mcp", "v2:AgentCapabilities", `session.mcp`);
classify("capability mcp.http", "v2:AgentCapabilities", `session.mcp.http`);
classify("capability mcp.stdio", "v2:AgentCapabilities", `session.mcp.stdio`);
classify("capability models", "v2:AgentCapabilities", `session.options`);
classify("capability recover", "v2:AgentCapabilities", `session.status`);
classify("capability rename", "v2:AgentCapabilities", `session.title`);
classify("capability sessions", "v2:AgentCapabilities", `session`);
classify("capability sessions.delete", "v2:AgentCapabilities", `session.delete`);
classify("capability system_prompt", "v2:AgentCapabilities", `session.systemPrompt`);
classify("capability system_prompt.modes", "v2:AgentCapabilities", `session.systemPrompt.mode`);
classify(
  "capability system_prompt.override",
  "v2:AgentCapabilities",
  `session.systemPrompt.mode.override`,
);
classify(
  "face R01",
  "v2:AgentCapabilities",
  `_meta auth._meta auth.status._meta providers._meta session._meta
session.additionalDirectories._meta session.archive._meta session.delete._meta
session.fork._meta session.mcp._meta session.mcp.acp._meta session.mcp.http._meta
session.mcp.stdio._meta session.options._meta session.prompt._meta session.prompt.audio._meta
session.prompt.embeddedContext._meta session.prompt.image._meta session.prompt.skill._meta
session.prompt.skill.inline._meta session.status._meta session.systemPrompt._meta
session.systemPrompt.mode._meta session.systemPrompt.mode.override._meta session.title._meta`,
);
classify("planned U1", "v2:AgentCapabilities", `session.mcp.acp`);
classify("planned U2", "v2:AgentCapabilities", `providers`);
classify("planned U3", "v2:AgentCapabilities", `session.archive`);
classify(
  "capability served",
  "v2:ClientCapabilities",
  `auth auth.terminal elicitation elicitation.form elicitation.url`,
);
classify(
  "capability display",
  "v2:ClientCapabilities",
  `session session.commands session.commands.skill session.promptSuggestions
session.promptSuggestions.audio session.promptSuggestions.embeddedContext
session.promptSuggestions.image`,
);
classify(
  "face R01",
  "v2:ClientCapabilities",
  `_meta auth._meta auth.terminal._meta elicitation._meta elicitation.form._meta
elicitation.url._meta session._meta session.commands._meta session.commands.skill._meta
session.promptSuggestions._meta session.promptSuggestions.audio._meta
session.promptSuggestions.embeddedContext._meta session.promptSuggestions.image._meta`,
);
