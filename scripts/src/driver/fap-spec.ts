import { isRecord } from "../core/files.ts";

/**
 * FAP ("for agent protocol") at the harness end: an agent attaches by speaking the wire below on
 * its stdin and stdout, or by being run in a herdr-core terminal through the bundled bridge,
 * which speaks the wire for it. A spec file (`<id>.json` in a drivers folder) is all it takes;
 * references/fap.md is the full description.
 *
 * Host to agent, one JSON object per line:
 *   { type: "hello", id, fap: 1 }                      answered by { type: "ready", id }
 *   { type: "prompt", id, turn_id, message }            answered by { type: "ack", id, status }
 *   { type: "steer", id, message }                      answered by { type: "ack", id, status }
 *   { type: "abort" }
 * Agent to host while a turn runs:
 *   { type: "assistant", text } { type: "thinking", text } { type: "notice", text }
 *   { type: "tool_start", id, name, input? } { type: "tool_end", id, output?, failed? }
 *   { type: "usage", input_tokens, output_tokens, cost_usd? } { type: "session", id, file? }
 *   { type: "turn_ended", status, response?, error? }    the last frame of every turn
 * The launch environment says what the turn runs with: FAP_VERSION, FAP_THREAD, FAP_MODEL,
 * FAP_PRESET, FAP_REASONING and, for a resumed session, FAP_SESSION and FAP_SESSION_FILE.
 */
export const FAP_VERSION = 1;

export const WIRES = ["fap", "terminal"] as const;
export type Wire = (typeof WIRES)[number];

export type FapSpec = {
  readonly fap: typeof FAP_VERSION;
  readonly id: string;
  readonly label: string;
  readonly wire: Wire;
  /** The agent's argv; its first word is looked up on PATH unless it is a path. */
  readonly command: readonly string[];
  readonly default_model?: string;
  /** The agent answers `steer` frames (always false over a terminal). */
  readonly steer?: boolean;
  /** The agent resumes the session FAP_SESSION names. */
  readonly resume?: boolean;
  readonly env?: Readonly<Record<string, string>>;
  /** What the agent's `usage` frames carry: "tokens" (the default), "tokens+cost" or "none". */
  readonly usage?: Usage;
};

const USAGES = ["tokens", "tokens+cost", "none"] as const;
type Usage = (typeof USAGES)[number];

const ID = /^[a-z][a-z0-9-]{1,31}$/;

const stringList = (value: unknown): value is readonly string[] =>
  Array.isArray(value) && value.every((item) => typeof item === "string");

/** What is wrong with a spec file's content, naming the field, or undefined when it is sound. */
export const specProblem = (value: unknown): string | undefined => {
  if (!isRecord(value)) return "the file is not a JSON object";
  if (value["fap"] !== FAP_VERSION) return `fap: must be ${FAP_VERSION}`;
  const id = value["id"];
  if (typeof id !== "string" || !ID.test(id)) return "id: 2-32 of a-z 0-9 -, starting a-z";
  if (typeof value["label"] !== "string") return "label: must be a string";
  if (!WIRES.some((wire) => wire === value["wire"])) return `wire: one of ${WIRES.join(", ")}`;
  const command = value["command"];
  if (!stringList(command) || command.length === 0 || command[0] === "") {
    return "command: a non-empty list of strings, the agent's argv";
  }
  for (const name of ["steer", "resume"] as const) {
    if (value[name] !== undefined && typeof value[name] !== "boolean") {
      return `${name}: must be true or false`;
    }
  }
  if (value["default_model"] !== undefined && typeof value["default_model"] !== "string") {
    return "default_model: must be a string";
  }
  if (value["usage"] !== undefined && !USAGES.some((usage) => usage === value["usage"])) {
    return `usage: one of ${USAGES.join(", ")}`;
  }
  const env = value["env"];
  if (
    env !== undefined &&
    !(isRecord(env) && Object.values(env).every((v) => typeof v === "string"))
  ) {
    return "env: an object of strings";
  }
  return undefined;
};

const isSpec = (value: unknown): value is FapSpec => specProblem(value) === undefined;

export const parseSpec = (text: string): FapSpec | { readonly reason: string } => {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    return { reason: `not JSON: ${error instanceof Error ? error.message : String(error)}` };
  }
  return isSpec(value) ? value : { reason: specProblem(value) ?? "not a spec" };
};
