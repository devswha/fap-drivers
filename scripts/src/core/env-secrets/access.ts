import { readFile } from "node:fs/promises";
import { PRESETS, presetCovers, type Preset } from "../../driver-kit/capabilities.ts";
import type { Settings } from "./env.ts";
import { isRecord, isSystemError } from "../disk/files.ts";
import { Refusal } from "../primitives/result.ts";
import { hostSetting } from "../primitives/host-names.ts";
import { configPath } from "./folders.ts";

// A host's two ceilings: the highest access level of an op it answers (every op declares one,
// ops/define.ts) and the most permissive preset a thread it runs may have. Its owner sets them in
// access.json; with no file both stay at the top, as every host before them was. A caller cannot
// move either: the file's path is read from FAP_DRIVERS_ACCESS_CONFIG in this process's own
// environment, never from a client's connect({ env }) or what another machine handed over.

export const ACCESS = ["read", "operate", "full"] as const;
export type Access = (typeof ACCESS)[number];

export type Ceilings = { readonly access: Access; readonly preset_ceiling: Preset };

export type HostCeilings = Ceilings & { readonly problem?: string };

const OPEN: Ceilings = { access: "full", preset_ceiling: "full-access" };
// A file the owner wrote and this host cannot follow grants the least, never the most.
const CLOSED: Ceilings = { access: "read", preset_ceiling: "read-only" };

export const accessCovers = (ceiling: Access, needed: Access): boolean =>
  ACCESS.indexOf(needed) <= ACCESS.indexOf(ceiling);

export const ceilingsPath = (settings: Settings): string =>
  hostSetting(process.env, "FAP_DRIVERS_ACCESS_CONFIG") ?? configPath(settings.home, "access.json");

// Handed names that steer a started agent around its preset: the FAP wire's own launch values
// (FAP_PRESET, FAP_MODEL...), the config folders that hold a harness's permission mode, sandbox
// and model, and the model overrides. Handed values exist for credentials, which are named
// freely, so no allowlist can hold them; these are refused by name instead.
const STEERING = [
  "FAP_*",
  "XDG_CONFIG_HOME",
  "CLAUDE_CONFIG_DIR",
  "CODEX_HOME",
  "ANTHROPIC_MODEL",
  "ANTHROPIC_SMALL_FAST_MODEL",
  "ANTHROPIC_DEFAULT_*",
  "CLAUDE_CODE_SUBAGENT_MODEL",
  "GEMINI_MODEL",
];

const steers = (name: string): boolean =>
  STEERING.some((pattern) =>
    pattern.endsWith("*") ? name.startsWith(pattern.slice(0, -1)) : name === pattern,
  );

const FIELDS = ["access", "preset_ceiling"];

const parsed = (text: string): Ceilings | string => {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (error) {
    if (error instanceof SyntaxError) return "it is not JSON";
    throw error;
  }
  if (!isRecord(json)) return "it is not a JSON object";
  const unknown = Object.keys(json).filter((key) => !FIELDS.includes(key));
  if (unknown.length > 0) return `it has unknown fields: ${unknown.join(", ")}`;
  const access =
    json["access"] === undefined ? OPEN.access : ACCESS.find((level) => level === json["access"]);
  if (access === undefined) return `access must be one of ${ACCESS.join(", ")}`;
  const preset_ceiling =
    json["preset_ceiling"] === undefined
      ? OPEN.preset_ceiling
      : PRESETS.find((preset) => preset === json["preset_ceiling"]);
  if (preset_ceiling === undefined) return `preset_ceiling must be one of ${PRESETS.join(", ")}`;
  return { access, preset_ceiling };
};

/** This host's ceilings, read afresh on every call so a change applies to the next one. */
export const readCeilings = async (settings: Settings): Promise<HostCeilings> => {
  let text: string;
  try {
    text = await readFile(ceilingsPath(settings), "utf8");
  } catch (error) {
    if (!isSystemError(error)) throw error;
    const code = isRecord(error) ? error["code"] : undefined;
    if (code === "ENOENT" || code === "ENOTDIR") return OPEN;
    return { ...CLOSED, problem: `it cannot be read (${String(code)})` };
  }
  const read = parsed(text);
  return typeof read === "string" ? { ...CLOSED, problem: read } : read;
};

const raise = (ceilings: HostCeilings): string =>
  ceilings.problem === undefined
    ? "Call within the ceiling, or ask the host's owner to raise it in ~/.config/fap-drivers/access.json."
    : "Ask the host's owner to fix ~/.config/fap-drivers/access.json: until it can be read, the host answers read calls only and runs no thread above read-only.";

const unread = (ceilings: HostCeilings) =>
  ceilings.problem === undefined ? {} : { config_problem: ceilings.problem };

export const accessDenied = (ceilings: HostCeilings, op: string, needed: Access): Refusal =>
  new Refusal(
    "scope_denied",
    `This host answers ${ceilings.access} calls only, and ${op} needs ${needed} access.`,
    {
      next_action: raise(ceilings),
      details: {
        reason: "access_ceiling",
        op,
        access: needed,
        ceiling: ceilings.access,
        ...unread(ceilings),
      },
    },
  );

/** What a thread is asked to run with: its preset, and the arguments that can step around one. */
export type PresetAsk = {
  readonly preset: Preset;
  readonly extra_args?: readonly string[] | undefined;
  readonly checks?: readonly unknown[] | undefined;
  /** The names a caller hands the agent (env.ts handedNames). */
  readonly env?: readonly string[];
};

type Beyond = {
  readonly field: "permission_preset" | "extra_args" | "checks" | "env";
  readonly names?: readonly string[];
};

/**
 * Whether a thread asked for `ask` may run under `ceiling`. Below full-access, extra_args (which
 * can carry a harness's own permission flags), checks (commands the runner itself runs after
 * every turn) and handed names that steer the agent are refused too: each could run above the
 * preset the ceiling allows.
 */
export const presetBeyond = (ceiling: Preset, ask: PresetAsk): Beyond | undefined => {
  if (!presetCovers(ceiling, ask.preset)) return { field: "permission_preset" };
  if (ceiling === "full-access") return undefined;
  if ((ask.extra_args?.length ?? 0) > 0) return { field: "extra_args" };
  if ((ask.checks?.length ?? 0) > 0) return { field: "checks" };
  const names = (ask.env ?? []).filter(steers);
  return names.length > 0 ? { field: "env", names } : undefined;
};

const allowedUnder = (ceiling: Preset): Preset[] =>
  PRESETS.filter((preset) => presetCovers(ceiling, preset));

const presetMessage = (
  where: string,
  ceiling: Preset,
  preset: Preset,
  { field, names }: Beyond,
): string => {
  if (field === "permission_preset")
    return `${where} runs threads up to ${ceiling}, and this thread asks for ${preset}.`;
  const what = field === "env" ? `the handed ${(names ?? []).join(", ")}` : field;
  return `${where} runs threads up to ${ceiling}, where ${what} could run above it.`;
};

const beyondDetails = ({ field, names }: Beyond) => ({
  field,
  ...(names === undefined ? {} : { names: [...names] }),
});

/** The refusal for a thread asked for `ask` on this host, or undefined when its ceilings allow it. */
export const presetCeilingRefusal = (
  ceilings: HostCeilings,
  ask: PresetAsk,
): Refusal | undefined => {
  const beyond = presetBeyond(ceilings.preset_ceiling, ask);
  if (beyond === undefined) return undefined;
  return new Refusal(
    "scope_denied",
    presetMessage("This host", ceilings.preset_ceiling, ask.preset, beyond),
    {
      next_action: raise(ceilings),
      details: {
        reason: "preset_ceiling",
        ...beyondDetails(beyond),
        preset: ask.preset,
        ceiling: ceilings.preset_ceiling,
        allowed: allowedUnder(ceilings.preset_ceiling),
        ...unread(ceilings),
      },
    },
  );
};

export const requirePresetCeiling = (ceilings: HostCeilings, ask: PresetAsk): void => {
  const refusal = presetCeilingRefusal(ceilings, ask);
  if (refusal !== undefined) throw refusal;
};

/** The caller's refusals, made from what the far host's hello reported, before anything is sent. */
export const farAccessDenied = (device: string, op: string, needed: Access, ceiling: Access) =>
  new Refusal(
    "scope_denied",
    `The host on ${device} answers ${ceiling} calls only, and ${op} needs ${needed} access. Nothing was sent.`,
    {
      next_action: `Call within that ceiling, or ask the owner of ${device} to raise it.`,
      details: { reason: "access_ceiling", device, op, access: needed, ceiling },
    },
  );

export const farPresetDenied = (device: string, ceiling: Preset, ask: PresetAsk) => {
  const beyond = presetBeyond(ceiling, ask);
  if (beyond === undefined) return undefined;
  return new Refusal(
    "scope_denied",
    `${presetMessage(`The host on ${device}`, ceiling, ask.preset, beyond)} Nothing was sent.`,
    {
      next_action: `Ask for a preset within ${ceiling}, or ask the owner of ${device} to raise it.`,
      details: {
        reason: "preset_ceiling",
        device,
        ...beyondDetails(beyond),
        preset: ask.preset,
        ceiling,
        allowed: allowedUnder(ceiling),
      },
    },
  );
};
