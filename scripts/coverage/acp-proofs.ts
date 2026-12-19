// The clauses that prove each row (plan section 7). A deferred row, `planned U1` to `U4`, has none.
/** Wire clauses (A) and round-trip clauses (R), by the id a proof names. */
export const clauses = new Map([
  ["A01", "A01-NEGOTIATE"],
  ["A02", "A02-DECLARED"],
  ["A03", "A03-GATED"],
  ["A04", "A04-SESSION"],
  ["A05", "A05-PROMPT"],
  ["A06", "A06-UPDATES"],
  ["A07", "A07-PERMISSION"],
  ["A08", "A08-FS"],
  ["A09", "A09-TERMINAL"],
  ["A10", "A10-ELICIT"],
  ["A11", "A11-ACCOUNT"],
  ["A12", "A12-MCP"],
  ["A13", "A13-CANCEL"],
  ["A14", "A14-CONFIG"],
  ["A15", "A15-STATE"],
  ["A16", "A16-ENTITY"],
  ["A17", "A17-SESSIONS"],
  ["A18", "A18-META"],
  ["A19", "A19-EXT"],
  ["R01", "R01-CAPS"],
  ["R02", "R02-UPDATES"],
  ["R03", "R03-CONTENT"],
  ["R04", "R04-REQUESTS"],
  ["R05", "R05-CONTROL"],
  ["R06", "R06-REPLAY"],
  ["R07", "R07-SDK-CLIENT"],
  ["R08", "R08-EDITOR"],
]);
export const proofs = new Map<string, readonly string[]>();
function prove(ids: readonly string[], prefix: string, names: string) {
  for (const name of names.trim().split(/\s+/)) proofs.set(`${prefix}:${name}`, ids);
}
prove(
  ["R01"],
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
prove(["A03", "A11"], "v1:AgentCapabilities", `auth auth.logout auth.status`);
prove(
  ["A03", "A04"],
  "v1:AgentCapabilities",
  `loadSession sessionCapabilities sessionCapabilities.close sessionCapabilities.fork sessionCapabilities.resume`,
);
prove(
  ["A03", "A12"],
  "v1:AgentCapabilities",
  `mcpCapabilities mcpCapabilities.http mcpCapabilities.sse sessionCapabilities.additionalDirectories sessionCapabilities.systemPrompt sessionCapabilities.systemPrompt.mode sessionCapabilities.systemPrompt.mode.override`,
);
prove(
  ["A03", "A05"],
  "v1:AgentCapabilities",
  `promptCapabilities promptCapabilities.audio promptCapabilities.embeddedContext promptCapabilities.image`,
);
prove(
  ["A03", "A17"],
  "v1:AgentCapabilities",
  `sessionCapabilities.delete sessionCapabilities.list`,
);
prove(
  ["A03", "A14"],
  "v1:AgentCapabilities",
  `sessionCapabilities.options sessionCapabilities.title`,
);
prove(["A03", "A15"], "v1:AgentCapabilities", `sessionCapabilities.status`);
prove(
  ["R01"],
  "v1:ClientCapabilities",
  `_meta auth._meta elicitation._meta elicitation.form._meta elicitation.url._meta fs._meta
plan._meta session._meta session.configOptions._meta session.configOptions.boolean._meta
session.promptSuggestions._meta session.promptSuggestions.audio._meta
session.promptSuggestions.embeddedContext._meta session.promptSuggestions.image._meta
subagents._meta`,
);
prove(["A02", "A11"], "v1:ClientCapabilities", `auth auth.terminal`);
prove(["A02", "A10"], "v1:ClientCapabilities", `elicitation elicitation.form elicitation.url`);
prove(["A02", "A08"], "v1:ClientCapabilities", `fs fs.readTextFile fs.writeTextFile`);
prove(["A02", "A09"], "v1:ClientCapabilities", `terminal`);
prove(
  ["A02", "A14"],
  "v1:ClientCapabilities",
  `session.configOptions session.configOptions.boolean`,
);
prove(
  ["A02", "A06"],
  "v1:ClientCapabilities",
  `plan session session.compaction session.cursors session.notices session.promptSuggestions session.promptSuggestions.audio session.promptSuggestions.embeddedContext session.promptSuggestions.image subagents`,
);
prove(["A05", "R03"], "v1:ContentBlock", `audio image resource resource_link`);
prove(["A05"], "v1:ContentBlock", `text`);
prove(
  ["A06", "R02"],
  "v1:SessionUpdate",
  `agent_message_chunk agent_thought_chunk available_commands_update compaction_summary_chunk
compaction_update config_option_update current_mode_update cursor_update notice plan
plan_removed plan_update prompt_suggestions_update session_info_update session_message
session_message_chunk subagent_update tool_call tool_call_update usage_update
user_message_chunk`,
);
prove(["A11"], "v1:agent", `auth/status authenticate logout`);
prove(["A01"], "v1:agent", `initialize`);
prove(["A13"], "v1:agent", `session/cancel`);
prove(["A04"], "v1:agent", `session/close session/fork session/load session/new session/resume`);
prove(["A17"], "v1:agent", `session/delete session/list`);
prove(
  ["A14"],
  "v1:agent",
  `session/options session/set_config_option session/set_mode session/set_title`,
);
prove(["A05"], "v1:agent", `session/prompt`);
prove(["A11"], "v1:client", `auth/status_update`);
prove(["A10"], "v1:client", `elicitation/complete elicitation/create`);
prove(["A08"], "v1:client", `fs/read_text_file fs/write_text_file`);
prove(["A07"], "v1:client", `session/request_permission`);
prove(["A06"], "v1:client", `session/update`);
prove(
  ["A09"],
  "v1:client",
  `terminal/create terminal/kill terminal/output terminal/release terminal/wait_for_exit`,
);
prove(["A13"], "v1:protocol", `$/cancel_request`);
prove(
  ["R01"],
  "v2:AgentCapabilities",
  `_meta auth._meta auth.status._meta providers._meta session._meta
session.additionalDirectories._meta session.archive._meta session.delete._meta
session.fork._meta session.mcp._meta session.mcp.acp._meta session.mcp.http._meta
session.mcp.stdio._meta session.options._meta session.prompt._meta session.prompt.audio._meta
session.prompt.embeddedContext._meta session.prompt.image._meta session.prompt.skill._meta
session.prompt.skill.inline._meta session.status._meta session.systemPrompt._meta
session.systemPrompt.mode._meta session.systemPrompt.mode.override._meta session.title._meta`,
);
prove(["A03", "A11"], "v2:AgentCapabilities", `auth auth.status`);
prove(["A03", "A04"], "v2:AgentCapabilities", `session session.fork`);
prove(
  ["A03", "A12"],
  "v2:AgentCapabilities",
  `session.additionalDirectories session.mcp session.mcp.http session.mcp.stdio session.systemPrompt session.systemPrompt.mode session.systemPrompt.mode.override`,
);
prove(["A03", "A17"], "v2:AgentCapabilities", `session.delete`);
prove(["A03", "A14"], "v2:AgentCapabilities", `session.options session.title`);
prove(
  ["A03", "A05"],
  "v2:AgentCapabilities",
  `session.prompt session.prompt.audio session.prompt.embeddedContext session.prompt.image session.prompt.skill session.prompt.skill.inline`,
);
prove(["A03", "A15"], "v2:AgentCapabilities", `session.status`);
prove(
  ["R01"],
  "v2:ClientCapabilities",
  `_meta auth._meta auth.terminal._meta elicitation._meta elicitation.form._meta
elicitation.url._meta session._meta session.commands._meta session.commands.skill._meta
session.promptSuggestions._meta session.promptSuggestions.audio._meta
session.promptSuggestions.embeddedContext._meta session.promptSuggestions.image._meta`,
);
prove(["A02", "A11"], "v2:ClientCapabilities", `auth auth.terminal`);
prove(["A02", "A10"], "v2:ClientCapabilities", `elicitation elicitation.form elicitation.url`);
prove(
  ["A02", "A06"],
  "v2:ClientCapabilities",
  `session session.commands session.commands.skill session.promptSuggestions session.promptSuggestions.audio session.promptSuggestions.embeddedContext session.promptSuggestions.image`,
);
prove(["A05", "R03"], "v2:ContentBlock", `audio image resource resource_link`);
prove(["R03"], "v2:ContentBlock", `other`);
prove(["A05"], "v2:ContentBlock", `skill text`);
prove(
  ["A06", "R02"],
  "v2:SessionUpdate",
  `agent_message agent_message_chunk agent_thought agent_thought_chunk available_commands_update
compaction_summary_chunk compaction_update config_option_update cursor_update notice
plan_removed plan_update prompt_suggestions_update replay_complete session_info_update
session_message session_message_chunk state_update subagent_update terminal_output_chunk
terminal_update tool_call_content_chunk tool_call_update usage_update user_message
user_message_chunk`,
);
prove(["R02"], "v2:SessionUpdate", `other`);
prove(["A11"], "v2:agent", `auth/login auth/logout auth/status`);
prove(["A01"], "v2:agent", `initialize`);
prove(["A13"], "v2:agent", `session/cancel`);
prove(["A04"], "v2:agent", `session/close session/fork session/new session/resume`);
prove(["A17"], "v2:agent", `session/delete session/list`);
prove(["A14"], "v2:agent", `session/options session/set_config_option session/set_title`);
prove(["A05"], "v2:agent", `session/prompt`);
prove(["A15"], "v2:agent", `session/status`);
prove(["A16"], "v2:agent", `terminal/cancel tool_call/cancel`);
prove(["A11"], "v2:client", `auth/status_update`);
prove(["A10"], "v2:client", `elicitation/complete elicitation/create`);
prove(["A07"], "v2:client", `session/request_permission`);
prove(["A06"], "v2:client", `session/update`);
prove(["A13"], "v2:protocol", `$/cancel_request`);
