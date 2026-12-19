// Entries are explicit: refreshing the schema must never classify a new row by default.
export type Verdict = `${"planned" | "call" | "host" | "event"} ${string}`;
export const verdicts = new Map<string, Verdict>();
function classify(target: Verdict, prefix: string, names: string) {
  for (const name of names.trim().split(/\s+/)) verdicts.set(`${prefix}:${name}`, target);
}
classify(
  "planned A4",
  "v1:agent",
  `auth/status authenticate logout mcp/message providers/disable providers/list providers/set
session/archive session/delete session/list session/options session/set_config_option
session/set_mode session/status session/unarchive`,
);
classify("call harnesses", "v1:agent", `initialize`);
verdicts.set("v1:agent:session/cancel", "call thread_interrupt");
classify("call thread_close", "v1:agent", `session/close`);
classify("call thread_create", "v1:agent", `session/fork session/new`);
classify("host src/drivers/agy-acp.ts", "v1:agent", `session/resume`);
classify("planned A3", "v1:agent", `session/load`);
classify("call thread_send", "v1:agent", `session/prompt`);
classify("call thread_rename", "v1:agent", `session/set_title`);
classify(
  "planned A3",
  "v1:client",
  `auth/status_update elicitation/complete elicitation/create fs/read_text_file
fs/write_text_file mcp/message terminal/create terminal/kill terminal/output terminal/release
terminal/wait_for_exit`,
);
classify("host src/driver/acp-frames.ts", "v1:client", `session/request_permission session/update`);
classify("planned A3", "v1:protocol", `$/cancel_request`);
classify("planned A8", "v1:proxy", `proxy/initialize proxy/successor`);
classify("event text", "v1:SessionUpdate", `agent_message_chunk`);
classify("event thinking", "v1:SessionUpdate", `agent_thought_chunk`);
classify(
  "planned A3",
  "v1:SessionUpdate",
  `available_commands_update compaction_summary_chunk compaction_update config_option_update
current_mode_update cursor_update notice plan plan_removed plan_update
prompt_suggestions_update session_info_update session_message session_message_chunk
subagent_update usage_update user_message_chunk`,
);
classify("event tool_start", "v1:SessionUpdate", `tool_call`);
classify("event tool_end", "v1:SessionUpdate", `tool_call_update`);
classify("planned A3", "v1:ContentBlock", `audio image resource resource_link`);
classify("call thread_send", "v1:ContentBlock", `text`);
classify(
  "planned A8",
  "v1:AgentCapabilities",
  `_meta auth._meta auth.logout._meta auth.status._meta mcpCapabilities._meta
promptCapabilities._meta providers._meta sessionCapabilities._meta
sessionCapabilities.additionalDirectories._meta sessionCapabilities.archive._meta
sessionCapabilities.close._meta sessionCapabilities.delete._meta
sessionCapabilities.fork._meta sessionCapabilities.list._meta
sessionCapabilities.options._meta sessionCapabilities.resume._meta
sessionCapabilities.status._meta sessionCapabilities.systemPrompt._meta
sessionCapabilities.systemPrompt.mode._meta
sessionCapabilities.systemPrompt.mode.override._meta sessionCapabilities.title._meta`,
);
classify(
  "planned A3",
  "v1:AgentCapabilities",
  `auth auth.logout auth.status loadSession mcpCapabilities mcpCapabilities.acp
mcpCapabilities.http mcpCapabilities.sse promptCapabilities promptCapabilities.audio
promptCapabilities.embeddedContext promptCapabilities.image providers sessionCapabilities
sessionCapabilities.additionalDirectories sessionCapabilities.archive
sessionCapabilities.close sessionCapabilities.delete sessionCapabilities.fork
sessionCapabilities.list sessionCapabilities.options sessionCapabilities.resume
sessionCapabilities.status sessionCapabilities.systemPrompt
sessionCapabilities.systemPrompt.mode sessionCapabilities.systemPrompt.mode.override
sessionCapabilities.title`,
);
classify(
  "planned A8",
  "v1:ClientCapabilities",
  `_meta auth._meta elicitation._meta elicitation.form._meta elicitation.url._meta fs._meta
plan._meta session._meta session.configOptions._meta session.configOptions.boolean._meta
session.promptSuggestions._meta session.promptSuggestions.audio._meta
session.promptSuggestions.embeddedContext._meta session.promptSuggestions.image._meta
subagents._meta`,
);
classify(
  "planned A3",
  "v1:ClientCapabilities",
  `auth auth.terminal elicitation elicitation.form elicitation.url fs fs.readTextFile
fs.writeTextFile plan session session.compaction session.configOptions
session.configOptions.boolean session.cursors session.notices session.promptSuggestions
session.promptSuggestions.audio session.promptSuggestions.embeddedContext
session.promptSuggestions.image subagents terminal`,
);
classify(
  "planned A4",
  "v2:agent",
  `auth/login auth/logout auth/status mcp/message providers/disable providers/list providers/set
session/archive session/delete session/list session/options session/set_config_option
session/status session/unarchive terminal/cancel tool_call/cancel`,
);
classify("call harnesses", "v2:agent", `initialize`);
verdicts.set("v2:agent:session/cancel", "call thread_interrupt");
classify("call thread_close", "v2:agent", `session/close`);
classify("call thread_create", "v2:agent", `session/fork session/new`);
classify("call thread_send", "v2:agent", `session/prompt`);
classify("host src/drivers/agy-acp.ts", "v2:agent", `session/resume`);
classify("call thread_rename", "v2:agent", `session/set_title`);
classify(
  "planned A3",
  "v2:client",
  `auth/status_update elicitation/complete elicitation/create mcp/message`,
);
classify("host src/driver/acp-frames.ts", "v2:client", `session/request_permission session/update`);
classify("planned A3", "v2:protocol", `$/cancel_request`);
classify("planned A8", "v2:proxy", `proxy/initialize proxy/successor`);
classify(
  "planned A3",
  "v2:SessionUpdate",
  `agent_message agent_thought available_commands_update compaction_summary_chunk
compaction_update config_option_update cursor_update notice plan_removed plan_update
prompt_suggestions_update replay_complete session_info_update session_message
session_message_chunk state_update subagent_update terminal_output_chunk terminal_update
tool_call_content_chunk usage_update user_message user_message_chunk`,
);
classify("event text", "v2:SessionUpdate", `agent_message_chunk`);
classify("event thinking", "v2:SessionUpdate", `agent_thought_chunk`);
classify("planned A8", "v2:SessionUpdate", `other`);
classify("event tool_end", "v2:SessionUpdate", `tool_call_update`);
classify("planned A3", "v2:ContentBlock", `audio image resource resource_link skill`);
classify("planned A8", "v2:ContentBlock", `other`);
classify("call thread_send", "v2:ContentBlock", `text`);
classify(
  "planned A8",
  "v2:AgentCapabilities",
  `_meta auth._meta auth.status._meta providers._meta session._meta
session.additionalDirectories._meta session.archive._meta session.delete._meta
session.fork._meta session.mcp._meta session.mcp.acp._meta session.mcp.http._meta
session.mcp.stdio._meta session.options._meta session.prompt._meta session.prompt.audio._meta
session.prompt.embeddedContext._meta session.prompt.image._meta session.prompt.skill._meta
session.prompt.skill.inline._meta session.status._meta session.systemPrompt._meta
session.systemPrompt.mode._meta session.systemPrompt.mode.override._meta session.title._meta`,
);
classify(
  "planned A3",
  "v2:AgentCapabilities",
  `auth auth.status providers session session.additionalDirectories session.archive
session.delete session.fork session.mcp session.mcp.acp session.mcp.http session.mcp.stdio
session.options session.prompt session.prompt.audio session.prompt.embeddedContext
session.prompt.image session.prompt.skill session.prompt.skill.inline session.status
session.systemPrompt session.systemPrompt.mode session.systemPrompt.mode.override
session.title`,
);
classify(
  "planned A8",
  "v2:ClientCapabilities",
  `_meta auth._meta auth.terminal._meta elicitation._meta elicitation.form._meta
elicitation.url._meta session._meta session.commands._meta session.commands.skill._meta
session.promptSuggestions._meta session.promptSuggestions.audio._meta
session.promptSuggestions.embeddedContext._meta session.promptSuggestions.image._meta`,
);
classify(
  "planned A3",
  "v2:ClientCapabilities",
  `auth auth.terminal elicitation elicitation.form elicitation.url session session.commands
session.commands.skill session.promptSuggestions session.promptSuggestions.audio
session.promptSuggestions.embeddedContext session.promptSuggestions.image`,
);
