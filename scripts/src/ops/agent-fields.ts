import { s } from "../../vendor/surface/index.ts";

// The fields of the calls on an agent's own options, sessions and sign-in (ops/config.ts,
// ops/account.ts), beside fields.ts.

export const config_value = s.json<string | boolean>({
  anyOf: [{ type: "string" }, { type: "boolean" }],
  description: "A select option's value id, or true or false for a boolean option.",
});
export const config_set_value = s.json<string | boolean | null>({
  anyOf: [{ type: "string" }, { type: "boolean" }, { type: "null" }],
  description:
    "A select option's value id, true or false for a boolean option, or null to release a held value.",
});
export const create_config = s.record(config_value, {
  description:
    "The agent's config options to start with, by option id; applied when the session opens.",
});
export const config_id = s.string({
  description: "An option's id, as thread_config_get lists it.",
});
export const session_id = s.string({
  description: "One of the agent's own sessions, as sessions lists it.",
});
export const page_cursor = s.string({ description: "The next_cursor of the page before." });
export const method_id = s.string({
  description: "A sign-in method of the agent, as harnesses() lists it. Default: its first.",
});
