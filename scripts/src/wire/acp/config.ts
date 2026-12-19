import { asText, isRecord, type Json } from "../../core/disk/files.ts";
import type { ConfigValues } from "../../driver-kit/contract.ts";
import type { Ask } from "../../driver-kit/specs.ts";
import type { AcpVersion } from "./capabilities.ts";
import { AcpError, call } from "./jsonrpc.ts";
import { fapObject } from "./names.ts";

// An agent's config options as the host keeps them: the `configOptions` a session's new, load or
// resume answer carries, in FAP's names, and on v1 an agent's modes as one more option of id and
// category `mode` when it has no such option of its own. The snapshot reaches the thread's log as
// a `config` event at the session's first turn; thread_config_get reads the newest one.

const modeOption = (modes: Json): Json | undefined => {
  const available = modes["availableModes"];
  if (!Array.isArray(available)) return undefined;
  return {
    id: "mode",
    name: "Mode",
    category: "mode",
    type: "select",
    current_value: asText(modes["currentModeId"]) ?? null,
    options: available.filter(isRecord).map((mode) => fapObject(mode)),
  };
};

/** The options a session answer carries, modes folded in as the `mode` option. */
export const optionsOf = (answer: Json): readonly Json[] => {
  const own = Array.isArray(answer["configOptions"])
    ? answer["configOptions"].filter(isRecord).map(fapObject)
    : [];
  const modes = isRecord(answer["modes"]) ? modeOption(answer["modes"]) : undefined;
  return modes === undefined || own.some((option) => option["id"] === "mode")
    ? own
    : [...own, modes];
};

/**
 * Sets the thread's own config values, after the preset, model and level: a caller's choice of an
 * option is the last word. The `mode` option of an agent with modes and no such option is its mode.
 */
/** A value the agent refused, said to the caller as a notice of the turn. */
export type Refused = {
  readonly config_id: string;
  readonly value: string | boolean;
  readonly said: string;
};

export type Applied = {
  readonly refused: readonly Refused[];
  /** The agent's options after the values it took, where its replies carry them. */
  readonly options?: readonly Json[];
};

/**
 * Sets the thread's own values one by one. A value the agent refuses is not applied and is
 * reported, never the turn's end: the session runs with what the agent holds.
 */
export const applyConfig = async (
  ask: Ask,
  sessionId: string,
  answer: Json,
  values: ConfigValues | undefined,
  version: AcpVersion = "v1",
): Promise<Applied> => {
  const own = Array.isArray(answer["configOptions"])
    ? answer["configOptions"].filter(isRecord)
    : [];
  const refused: Refused[] = [];
  let options: readonly Json[] | undefined;
  for (const [configId, value] of Object.entries(values ?? {})) {
    try {
      if (
        configId === "mode" &&
        !own.some((option) => option["id"] === "mode") &&
        isRecord(answer["modes"])
      )
        await call(ask, "session/set_mode", { sessionId, modeId: String(value) });
      else {
        const reply = await call(ask, "session/set_config_option", {
          sessionId,
          configId,
          value,
          ...(typeof value === "boolean"
            ? { type: "boolean" }
            : version === "v2"
              ? { type: "id" }
              : {}),
        });
        if (Array.isArray(reply["configOptions"]))
          options = reply["configOptions"].filter(isRecord).map(fapObject);
      }
    } catch (error) {
      if (!(error instanceof AcpError)) throw error;
      refused.push({ config_id: configId, value, said: error.message });
    }
  }
  return { refused, ...(options === undefined ? {} : { options }) };
};

/**
 * Why `value` is no value of option `id` in `options`, or undefined when it is one. A select takes
 * one of its listed values (grouped lists included), a boolean option a boolean.
 */
export const configProblem = (
  options: readonly Json[],
  id: string,
  value: string | boolean,
): string | undefined => {
  const option = options.find((each) => each["id"] === id);
  if (option === undefined) return `no option "${id}"`;
  if (option["type"] === "boolean")
    return typeof value === "boolean" ? undefined : `option "${id}" takes true or false`;
  const listed = (Array.isArray(option["options"]) ? option["options"] : [])
    .filter(isRecord)
    .flatMap((each) => (Array.isArray(each["options"]) ? each["options"].filter(isRecord) : [each]))
    .flatMap((each) => {
      const named = asText(each["value"]) ?? asText(each["id"]);
      return named === undefined ? [] : [named];
    });
  return typeof value === "string" && listed.includes(value)
    ? undefined
    : `option "${id}" takes one of ${listed.join(", ")}`;
};
