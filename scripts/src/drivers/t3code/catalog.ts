import { LEVELS, PRESETS, type Level, type Preset } from "../../driver-kit/capabilities.ts";
import type { Model } from "../../driver-kit/contract.ts";
import { Refusal } from "../../core/primitives/result.ts";
import type { ListedModel, Provider, Selection } from "./answers.ts";
import { ACCESS } from "./auth.ts";
import { capabilities, type RuntimeMode } from "./client.ts";
import type { Session } from "./mcp.ts";

// What T3 Code offers, read from orchestrator_capabilities: a model is `<provider instance>/<model
// id>`, a reasoning level is the option of that model whose values hold the level's name (codex
// reasoningEffort, claudeAgent effort, antigravity thought_level, omo thinking alike, found by the
// values, never by a table of provider names), and a preset is the runtime mode it maps to, cut to
// what the provider lists and what the sign-in may grant.

/** The model a create names none with: T3 Code's own choice for a new thread, and what a fork holds. */
export const T3_DEFAULT = "default";

export const MODE_OF: Readonly<Record<Preset, RuntimeMode>> = {
  "full-access": "full-access",
  auto: "auto",
  "accept-edits": "auto-accept-edits",
  "read-only": "approval-required",
};

export type Named = { readonly instanceId?: string; readonly model: string };

/** `omo/anthropic/claude-haiku-5-5` is model `anthropic/claude-haiku-5-5` of instance `omo`. */
export const splitModel = (name: string): Named => {
  const slash = name.indexOf("/");
  return slash <= 0
    ? { model: name }
    : { instanceId: name.slice(0, slash), model: name.slice(slash + 1) };
};

/** The option and value a level sets on `model`, or undefined when the model has no such value. */
export const optionFor = (
  model: ListedModel,
  level: Level,
): { readonly id: string; readonly value: string } | undefined => {
  const spelled = level === "off" ? ["off", "none"] : [level];
  for (const option of model.options ?? []) {
    const value = spelled.find((each) => option.values.includes(each));
    if (value !== undefined) return { id: option.id, value };
  }
  return undefined;
};

export const levelsOf = (model: ListedModel): Level[] =>
  LEVELS.filter((level) => optionFor(model, level) !== undefined);

const usableProvider = (provider: Provider): boolean => provider.constraints.length === 0;

export const listModels = (providers: readonly Provider[]): Model[] =>
  providers.filter(usableProvider).flatMap((provider) =>
    provider.models.map((model) => {
      const reasoning = levelsOf(model);
      const label = `${provider.displayName ?? provider.providerInstanceId}: ${model.label ?? model.id}`;
      return {
        id: `${provider.providerInstanceId}/${model.id}`,
        label,
        ...(reasoning.length === 0 ? {} : { reasoning }),
      };
    }),
  );

/** The presets a provider runs under a sign-in that may grant `access` at most. */
export const presetsFor = (provider: Provider, access: RuntimeMode): Preset[] =>
  PRESETS.filter((preset) => {
    const mode = MODE_OF[preset];
    const listed = provider.runtimeModes === undefined || provider.runtimeModes.includes(mode);
    return listed && ACCESS.indexOf(mode) >= ACCESS.indexOf(access);
  });

export type Found = { readonly provider: Provider; readonly model: ListedModel };

type Lookup = { readonly usable: readonly Found[]; readonly blocked: readonly Found[] };

/**
 * Every model T3 lists under that name, on a provider that can run it or on one T3 reports with
 * constraints ("Provider instance is disabled."). T3 lists at most eight models of a large catalog
 * unless searched, so the model's own id is the search.
 */
const lookup = async (session: Session, name: string): Promise<Lookup> => {
  const named = splitModel(name);
  const { providers } = await capabilities(session, named.model);
  const hits = providers.flatMap((provider) =>
    provider.models
      .filter((model) => model.id === named.model)
      .filter(
        () => named.instanceId === undefined || provider.providerInstanceId === named.instanceId,
      )
      .map((model) => ({ provider, model })),
  );
  return {
    usable: hits.filter((hit) => usableProvider(hit.provider)),
    blocked: hits.filter((hit) => !usableProvider(hit.provider)),
  };
};

/** The exact model a usable provider lists under that name, or every candidate when not one. */
export const findModel = async (session: Session, name: string): Promise<Found | Found[]> => {
  const { usable } = await lookup(session, name);
  const [only, ...others] = usable;
  return only !== undefined && others.length === 0 ? only : [...usable];
};

/** The modelSelection a turn runs with: the model and, for a level, its own option. */
export const selectionOf = (found: Found, level: Level | undefined): Selection => {
  const option = level === undefined ? undefined : optionFor(found.model, level);
  return {
    instanceId: found.provider.providerInstanceId,
    model: found.model.id,
    ...(option === undefined ? {} : { options: [{ id: option.id, value: option.value }] }),
  };
};

/** Whether `held` is `asked`: the same instance and model, and every option asked for at its value. */
export const holds = (held: Selection, asked: Selection): boolean =>
  held.instanceId === asked.instanceId &&
  held.model === asked.model &&
  (asked.options ?? []).every((option) =>
    (held.options ?? []).some((each) => each.id === option.id && each.value === option.value),
  );

export const describe = (selection: Selection): string =>
  [
    `${selection.instanceId}/${selection.model}`,
    ...(selection.options ?? []).map((option) => `${option.id}=${String(option.value)}`),
  ].join(" ");

/**
 * The model a create names, checked exactly; refused model_ambiguous, or model_not_found naming
 * why: no provider lists it, or the providers that do are ones T3 cannot run (their constraints).
 */
export const requireModel = async (session: Session, name: string): Promise<Found> => {
  const { usable, blocked } = await lookup(session, name);
  const [only, ...others] = usable;
  if (only !== undefined && others.length === 0) return only;
  const candidates = usable.map((each) => `${each.provider.providerInstanceId}/${each.model.id}`);
  if (candidates.length > 1) {
    throw new Refusal("model_ambiguous", `"${name}" names ${candidates.length} T3 Code models.`, {
      next_action: "Pass one of the candidates, provider first.",
      details: { candidates },
    });
  }
  const constraints = blocked.flatMap((each) =>
    each.provider.constraints.map((text) => `${each.provider.providerInstanceId}: ${text}`),
  );
  if (constraints.length > 0) {
    throw new Refusal(
      "model_not_found",
      `T3 Code lists "${name}" only on providers it cannot run: ${constraints.join("; ")}`,
      {
        next_action: `Enable that provider in T3 Code's settings (${constraints.join("; ")}), or name a model of an enabled provider.`,
        details: { reason: "provider_unavailable", constraints },
      },
    );
  }
  throw new Refusal("model_not_found", `T3 Code lists no model "${name}".`, {
    next_action:
      'Call models({ harness: "t3code" }), or name a model as <provider instance>/<model id>.',
    details: { reason: "not_listed" },
  });
};

export const requireLevel = (found: Found, level: Level): void => {
  if (optionFor(found.model, level) !== undefined) return;
  const supported = levelsOf(found.model);
  throw new Refusal(
    "unsupported",
    `T3 Code's ${found.model.id} has no reasoning level "${level}".`,
    {
      next_action:
        supported.length === 0
          ? "Create it without reasoning."
          : `Use one of: ${supported.join(", ")}.`,
      details: {
        harness: "t3code",
        kind: "reasoning",
        wanted: level,
        supported,
        reason: "reasoning_unsupported",
      },
    },
  );
};

/** For T3's own default model, whose provider is unknown until it runs: the sign-in's ceiling alone. */
export const requireAccess = (preset: Preset, access: RuntimeMode): RuntimeMode => {
  const supported = PRESETS.filter(
    (each) => ACCESS.indexOf(MODE_OF[each]) >= ACCESS.indexOf(access),
  );
  if (supported.includes(preset)) return MODE_OF[preset];
  throw new Refusal(
    "unsupported",
    `This T3 Code sign-in (${access}) cannot run preset "${preset}".`,
    {
      next_action: `Use one of: ${supported.join(", ")}.`,
      details: {
        harness: "t3code",
        kind: "preset",
        wanted: preset,
        supported,
        reason: "preset_unsupported",
      },
    },
  );
};

export const requirePreset = (found: Found, preset: Preset, access: RuntimeMode): RuntimeMode => {
  const supported = presetsFor(found.provider, access);
  if (supported.includes(preset)) return MODE_OF[preset];
  throw new Refusal(
    "unsupported",
    `T3 Code's ${found.provider.providerInstanceId} cannot run preset "${preset}" under this sign-in (${access}).`,
    {
      next_action: `Use one of: ${supported.join(", ")}.`,
      details: {
        harness: "t3code",
        kind: "preset",
        wanted: preset,
        supported,
        reason: "preset_unsupported",
      },
    },
  );
};
