import { assertNever, Refusal } from "../core/primitives/result.ts";

export const PRESETS = ["full-access", "auto", "accept-edits", "read-only"] as const;
export type Preset = (typeof PRESETS)[number];

// The thread tools' reasoning set, so a level means the same thing whatever the harness.
export const LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type Level = (typeof LEVELS)[number];

const STRUCTURED = ["native", "prompted"] as const;
const USAGE = ["tokens", "tokens+cost", "none"] as const;
const HANDOVER = ["native", "skill-dir", "index"] as const;
const MODELS = ["listed", "free"] as const;
const PLACEMENT = ["local", "relay"] as const;

export type Placement = (typeof PLACEMENT)[number];

/** The content blocks every surface takes: text, and links it is handed as text (core/content/content.ts). */
export const CONTENT_BASELINE = ["text", "resource_link"] as const;

// ACP reserves a block type that begins with `_` for an implementation's own extension; one that
// does not is a named or future ACP type, which only a surface that names it may take.
export const isExtension = (type: string): boolean => type.startsWith("_");

/** Whether a surface takes a block of this type: it lists the type, or `other` for an extension. */
export const takesContent = (capabilities: Capabilities, type: string): boolean => {
  const listed = [...CONTENT_BASELINE, ...(capabilities.content ?? [])];
  return listed.includes(type) || (isExtension(type) && listed.includes("other"));
};

export type Capabilities = {
  readonly steer: boolean;
  readonly resume: boolean;
  readonly fork: boolean;
  readonly structured_output: (typeof STRUCTURED)[number];
  readonly usage: (typeof USAGE)[number];
  readonly presets: readonly Preset[];
  readonly reasoning: readonly Level[];
  readonly handover: (typeof HANDOVER)[number];
  readonly models: (typeof MODELS)[number];
  readonly placement: Placement;
  /**
   * The message travels on the harness's argv (it has no stdin form), so it is visible in the
   * local process list while the command runs. Absent for every harness that reads stdin.
   */
  readonly message_on_argv?: true;
  /**
   * Every create and send names its `sender`, and the harness receives each message as
   * `[sender] message`; a create or send without it is refused.
   */
  readonly requires_sender?: true;
  /**
   * The harness enforces json_schema as strict structured output: the root is an object without
   * anyOf, every object sets additionalProperties to false and lists every property in required,
   * and no unsupported composition keyword appears (core/content/strict-schema.ts). Absent for every other.
   */
  readonly strict_schema?: true;
  /**
   * The harness reports no tool calls (no tool_start or tool_end event), so its turns carry no
   * `failures`. Absent for every harness that reports them.
   */
  readonly tool_calls_unreported?: true;
  /** Only an explicit create may start this native UI. A person answers its prompts in the terminal. */
  readonly interactive_terminal?: true;
  /** Sign-in state is readable without a turn. Absent means false. */
  readonly account?: boolean;
  /** A model or reasoning change reaches a live conversation. Absent means false. */
  readonly live_reconfigure?: boolean;
  /**
   * The content block types the surface takes beyond text and resource links, such as `image`,
   * `audio` and `resource`, and `other` when it takes an extension block (a type that begins with `_`), whole.
   * Absent means none: a message with another block is refused.
   */
  readonly content?: readonly string[];
  /** The MCP server transports a thread may hand the harness's agent. Absent means none. */
  readonly mcp?: readonly ("stdio" | "http" | "sse")[];
  /** The system prompt modes a thread may give the agent. Absent means none. */
  readonly system_prompt?: readonly ("append" | "override")[];
  /** False when the harness cannot be told the thread's add_dirs. Absent means it can. */
  readonly add_dirs?: false;
};

/** Whether `preset` allows no more than `ceiling`: PRESETS runs from the most permissive down. */
export const presetCovers = (ceiling: Preset, preset: Preset): boolean =>
  PRESETS.indexOf(preset) >= PRESETS.indexOf(ceiling);

/**
 * The preset a create that names none runs with. Of the presets the harness lists at or under the
 * host's ceiling (core/env-secrets/access.ts): `full-access` when it is one, else the first. With none under
 * the ceiling it is the first preset listed, which the ceiling check refuses; a harness that lists
 * none is left with `full-access`, which its preset check refuses.
 */
export const defaultPreset = (
  { presets }: Pick<Capabilities, "presets">,
  ceiling: Preset = "full-access",
): Preset => {
  const allowed = presets.filter((preset) => presetCovers(ceiling, preset));
  return allowed.includes("full-access")
    ? "full-access"
    : (allowed[0] ?? presets[0] ?? "full-access");
};

const FEATURES = ["steer", "resume", "fork"] as const;
const OPTIONAL_FLAGS = ["account", "live_reconfigure"] as const;
const TRUE_FLAGS = [
  "strict_schema",
  "tool_calls_unreported",
  "requires_sender",
  "interactive_terminal",
] as const;
type Feature = (typeof FEATURES)[number];

export type Need =
  | { readonly kind: "feature"; readonly feature: Feature }
  | { readonly kind: "preset"; readonly preset: string }
  | { readonly kind: "reasoning"; readonly level: string }
  | { readonly kind: "placement"; readonly placement: string }
  | { readonly kind: "content"; readonly type: string };

type Capable = { readonly id: string; readonly capabilities: Capabilities };

const supportedFor = (capabilities: Capabilities, need: Need): readonly string[] => {
  switch (need.kind) {
    case "feature":
      return FEATURES.filter((feature) => capabilities[feature]);
    case "preset":
      return capabilities.presets;
    case "reasoning":
      return capabilities.reasoning;
    case "placement":
      return [capabilities.placement];
    case "content":
      return [...CONTENT_BASELINE, ...(capabilities.content ?? [])];
    default:
      return assertNever(need);
  }
};

const wantedOf = (need: Need): string => {
  switch (need.kind) {
    case "feature":
      return need.feature;
    case "preset":
      return need.preset;
    case "reasoning":
      return need.level;
    case "placement":
      return need.placement;
    case "content":
      return need.type;
    default:
      return assertNever(need);
  }
};

const nextAction = (need: Need, supported: readonly string[]): string => {
  if (need.kind === "feature" && need.feature === "steer") {
    return "Send with delivery follow_up, or call thread_interrupt first and send again.";
  }
  if (need.kind === "content" && isExtension(need.type)) {
    return "Use a surface whose capabilities.content lists other, such as acp-v2.";
  }
  if (need.kind === "content") {
    return `Put the file on the thread's machine and send a resource_link block naming it, or use a harness that takes ${need.type}.`;
  }
  return supported.length === 0 ? `Use another harness.` : `Use one of: ${supported.join(", ")}.`;
};

export const requireCapability = (driver: Capable, need: Need): void => {
  const supported = supportedFor(driver.capabilities, need);
  const wanted = wantedOf(need);
  if (
    need.kind === "content" ? takesContent(driver.capabilities, wanted) : supported.includes(wanted)
  )
    return;
  throw new Refusal(
    "unsupported",
    `The ${driver.id} harness does not support ${need.kind} "${wanted}".`,
    {
      next_action: nextAction(need, supported),
      details: {
        harness: driver.id,
        kind: need.kind,
        wanted,
        supported,
        reason:
          need.kind === "feature" ? `${need.feature}_unsupported` : `${need.kind}_unsupported`,
      },
    },
  );
};

export const isCapabilities = (value: unknown): value is Capabilities =>
  capabilitiesProblem(value) === undefined;

const oneOf = (choices: readonly string[], value: unknown): boolean =>
  choices.some((choice) => choice === value);

const allOf = (choices: readonly string[], value: unknown): boolean =>
  Array.isArray(value) && value.every((item: unknown) => oneOf(choices, item));

const isObject = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const contentTypes = (value: unknown): boolean =>
  value === undefined ||
  (Array.isArray(value) &&
    value.every(
      (type: unknown) => typeof type === "string" && type !== "" && !oneOf(CONTENT_BASELINE, type),
    ));

// Says what is wrong with a driver's capabilities, or nothing when they are well formed.
export const capabilitiesProblem = (value: unknown): string | undefined => {
  if (!isObject(value)) return "capabilities is not an object";
  const flag = FEATURES.find((feature) => typeof value[feature] !== "boolean");
  if (flag !== undefined) return `capabilities.${flag} is not a boolean`;
  const checks = [
    ["structured_output", oneOf(STRUCTURED, value["structured_output"])],
    ["usage", oneOf(USAGE, value["usage"])],
    ["presets", allOf(PRESETS, value["presets"])],
    ["reasoning", allOf(LEVELS, value["reasoning"])],
    ["handover", oneOf(HANDOVER, value["handover"])],
    ["models", oneOf(MODELS, value["models"])],
    ["placement", oneOf(PLACEMENT, value["placement"])],
  ] as const;
  if (value["message_on_argv"] !== undefined && value["message_on_argv"] !== true) {
    return "capabilities.message_on_argv is not absent or true";
  }
  const marked = TRUE_FLAGS.find((name) => value[name] !== undefined && value[name] !== true);
  if (marked !== undefined) return `capabilities.${marked} is not absent or true`;
  const optional = OPTIONAL_FLAGS.find(
    (name) => value[name] !== undefined && typeof value[name] !== "boolean",
  );
  if (optional !== undefined) return `capabilities.${optional} is not absent or a boolean`;
  if (!contentTypes(value["content"])) {
    return "capabilities.content is not absent or a list of block types other than text and resource_link";
  }
  const failed = checks.find(([, valid]) => !valid);
  return failed === undefined ? undefined : `capabilities.${failed[0]} is not valid`;
};
