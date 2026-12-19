import { basename, isAbsolute, resolve } from "node:path";
import { isRecord } from "../core/disk/files.ts";
import { MIN_HANDED } from "../core/redaction/redact.ts";
import { LEVELS, PRESETS, type Level, type Preset } from "./capabilities.ts";

/**
 * FAP ("for agent protocol") at the harness end: an agent attaches by speaking the wire below on
 * its stdin and stdout, or by being run in a herdr-core terminal through the bundled bridge,
 * which speaks the wire for it. A spec file (`<id>.json` in a drivers folder) is all it takes;
 * references/fap.md is the full description.
 *
 * Host to agent, one JSON object per line:
 *   { type: "hello", id, fap: 1 }                      answered by { type: "ready", id }
 *   { type: "prompt", id, turn_id, message, content? }  answered by { type: "ack", id, status }
 *     `content` is the caller's blocks, present when one is not text (an attachment is a
 *     resource_link to a file:// URL); `message` holds the same as text, each link as its URL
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

export const WIRES = ["fap", "terminal", "acp"] as const;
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
  /** For `wire: "acp"`: how the host speaks ACP to it (references/attach-a-harness.md). */
  readonly acp?: AcpBlock;
};

/** What a preset means to an ACP agent: its own config values, its mode, or launch arguments. */
export type PresetMap = {
  readonly config?: Readonly<Record<string, string | boolean>>;
  readonly mode?: string;
  readonly args?: readonly string[];
};

export type AcpBlock = {
  /** The ACP versions the surface list may hold, in order. */
  readonly versions?: readonly number[];
  /** The presets the agent offers, each mapped; without it only `full-access` is offered. */
  readonly presets?: Readonly<Partial<Record<Preset, PresetMap>>>;
  /** The levels the agent's `thought_level` option takes. */
  readonly reasoning?: readonly Level[];
  /** False: the host never declares file reads to the agent. */
  readonly fs?: boolean;
};

/** The ACP versions this host's wire speaks. */
export const ACP_VERSIONS = [1, 2] as const;

const USAGES = ["tokens", "tokens+cost", "none"] as const;
type Usage = (typeof USAGES)[number];

const ID = /^[a-z][a-z0-9-]{1,31}$/;

const INTERPRETER = /^(?:bun|node|deno|python[\d.]*|ruby|perl|sh|bash|zsh)$/;

// Which word of the command is the agent: its script when an interpreter runs a path
// (`bun ./agent.ts`, `python3 /opt/agent.py`), else the first word.
export const agentAt = (command: readonly string[]): number => {
  const [first = "", script = ""] = command;
  return INTERPRETER.test(basename(first)) && script.includes("/") && !script.startsWith("-")
    ? 1
    : 0;
};

// Words that make an interpreter run code given inline or a subcommand instead of a script file,
// which the FAP docs' "Loading spec files safely" says a host refuses (code-yeongyu/fap-drivers#10).
const INLINE = new Set(["-e", "-c", "-m", "-p", "--eval", "--print", "eval", "exec", "run", "x"]);
const inlineWord = (word: string): boolean =>
  INLINE.has(word) ||
  word.startsWith("--eval=") ||
  word.startsWith("--print=") ||
  // One of them with its value attached (`-cprint(1)`, `-mhttp.server`), or in a short cluster of
  // single-letter flags (`-ec`, `-ne`); a long value flag such as `-Xfrozen_modules=off` is not.
  /^-[ecmp]./.test(word) ||
  (/^-[A-Za-z]{2,3}$/.test(word) && /[ecmp]/.test(word));

/** The word that makes an interpreter run inline code, read up to its script; none for others. */
const inlineFlag = (command: readonly string[]): string | undefined => {
  if (!INTERPRETER.test(basename(command[0] ?? ""))) return undefined;
  for (const word of command.slice(1)) {
    if (inlineWord(word)) return word;
    if (!word.startsWith("-")) return undefined;
  }
  return undefined;
};

/**
 * The spec with its relative command words, the program and the script an interpreter runs,
 * anchored to the spec file's folder: a thread's working directory never shadows them (code-yeongyu/fap-drivers#10).
 */
export const anchored = (spec: FapSpec, dir: string): FapSpec => {
  const at = agentAt(spec.command);
  const command = spec.command.map((word, index) =>
    (index === 0 || index === at) && word.includes("/") && !isAbsolute(word)
      ? resolve(dir, word)
      : word,
  );
  return { ...spec, command };
};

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
  const inline = inlineFlag(command);
  if (inline !== undefined) {
    return `command: ${inline} makes ${command[0]} run inline code; name a script file`;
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
  const acp = value["acp"];
  if (acp !== undefined) {
    if (value["wire"] !== "acp") return "acp: only with wire acp";
    const problem = acpProblem(acp);
    if (problem !== undefined) return `acp.${problem}`;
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

const presetProblem = (preset: string, map: unknown): string | undefined => {
  if (!PRESETS.some((known) => known === preset)) return `${preset}: not a preset`;
  if (!isRecord(map)) return `${preset}: an object of config, mode or args`;
  const { config, mode, args, ...rest } = map;
  if (Object.keys(rest).length > 0) return `${preset}: only config, mode and args`;
  if (
    config !== undefined &&
    !(
      isRecord(config) &&
      Object.values(config).every((v) => typeof v === "string" || typeof v === "boolean")
    )
  )
    return `${preset}.config: an object of strings or booleans`;
  if (mode !== undefined && typeof mode !== "string") return `${preset}.mode: a string`;
  if (args !== undefined && !stringList(args)) return `${preset}.args: a list of strings`;
  return undefined;
};

const acpProblem = (acp: unknown): string | undefined => {
  if (!isRecord(acp)) return "an object";
  const { versions, presets, reasoning, fs, ...rest } = acp;
  const extra = Object.keys(rest)[0];
  if (extra !== undefined) return `${extra}: not a field`;
  if (
    versions !== undefined &&
    !(
      Array.isArray(versions) &&
      versions.length > 0 &&
      versions.every((v) => ACP_VERSIONS.some((known) => known === v))
    )
  )
    return `versions: a non-empty list of ${ACP_VERSIONS.join(", ")}`;
  if (presets !== undefined) {
    if (!isRecord(presets) || Object.keys(presets).length === 0)
      return "presets: an object of presets";
    for (const [preset, map] of Object.entries(presets)) {
      const problem = presetProblem(preset, map);
      if (problem !== undefined) return `presets.${problem}`;
    }
  }
  if (
    reasoning !== undefined &&
    !(
      Array.isArray(reasoning) &&
      reasoning.every((level) => LEVELS.some((known) => known === level))
    )
  )
    return `reasoning: a list of ${LEVELS.join(", ")}`;
  if (fs !== undefined && typeof fs !== "boolean") return "fs: true or false";
  return undefined;
};

const isSpec = (value: unknown): value is FapSpec => specProblem(value) === undefined;

// The host's own FAP_* variables are the host's to set: a spec's env names none of them, in any case
// (code-yeongyu/fap-drivers#18, the FAP docs' "Loading spec files safely").
const HOST_NAME = /^fap_/i;

/** The spec without the FAP_* names its env may hold, which the host sets itself. */
export const withoutHostNames = (spec: FapSpec): FapSpec =>
  spec.env === undefined
    ? spec
    : {
        ...spec,
        env: Object.fromEntries(Object.entries(spec.env).filter(([key]) => !HOST_NAME.test(key))),
      };

/** A spec's env entries long enough to mask (MIN_HANDED), whose values the host never shows. */
export const envSecrets = (spec: FapSpec): Readonly<Record<string, string>> =>
  Object.fromEntries(
    Object.entries(spec.env ?? {}).filter(([, value]) => value.length >= MIN_HANDED),
  );

const NAMED = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

/**
 * The spec with a leading `~` and every `${NAME}` in its env values read from `host`, this
 * machine's own environment; a name `host` does not set stays as written. One spec so serves on
 * any machine, and one spec per account names its own HOME (code-yeongyu/fap-drivers#14).
 */
export const expandEnv = (
  spec: FapSpec,
  host: Readonly<Record<string, string | undefined>>,
): FapSpec => {
  if (spec.env === undefined) return spec;
  const home = host["HOME"];
  const expand = (value: string): string =>
    (home !== undefined && (value === "~" || value.startsWith("~/"))
      ? `${home}${value.slice(1)}`
      : value
    ).replace(NAMED, (whole: string, name: string) => host[name] ?? whole);
  return {
    ...spec,
    env: Object.fromEntries(Object.entries(spec.env).map(([key, value]) => [key, expand(value)])),
  };
};

export const parseSpec = (text: string): FapSpec | { readonly reason: string } => {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    return { reason: `not JSON: ${error instanceof Error ? error.message : String(error)}` };
  }
  return isSpec(value) ? value : { reason: specProblem(value) ?? "not a spec" };
};
