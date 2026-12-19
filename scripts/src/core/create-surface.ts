import { defaultPreset } from "../driver/capabilities.ts";
import type { Driver, Surface } from "../driver/contract.ts";
import { legacySurface, surfacesOf } from "../driver/surfaces.ts";
import type { CreateInput } from "./create-params.ts";
import { probeSurface } from "./drivers.ts";
import type { Settings } from "./env.ts";
import { Refusal } from "./result.ts";

/** What a create needs of a surface, beyond being located and usable. */
export type SurfaceNeeds = {
  /** The preset the call named; without one each surface is judged by its own default. */
  readonly preset?: string;
  readonly reasoning?: string;
  readonly fork: boolean;
  /** The create carries a first message, so it must run now on a surface that can. */
  readonly prompted: boolean;
  /** The one surface the call asked for, or a fork's source surface. */
  readonly wanted?: string;
};

export type SurfaceReason = {
  readonly id: string;
  readonly reason: string;
  readonly next_action?: string;
};

export const needsOf = (input: CreateInput, wanted: string | undefined): SurfaceNeeds => ({
  ...(input.permission_preset === undefined ? {} : { preset: input.permission_preset }),
  fork: input.fork_from !== undefined,
  prompted: input.prompt !== undefined,
  ...(input.reasoning === undefined ? {} : { reasoning: input.reasoning }),
  ...(wanted === undefined ? {} : { wanted }),
});

const lacking = (surface: Surface, needs: SurfaceNeeds): string | undefined => {
  const { capabilities } = surface;
  const wanted = needs.preset ?? defaultPreset(capabilities);
  if (!capabilities.presets.some((preset) => preset === wanted)) return "preset_unsupported";
  if (
    needs.reasoning !== undefined &&
    !capabilities.reasoning.some((level) => level === needs.reasoning)
  ) {
    return "reasoning_unsupported";
  }
  return needs.fork && !capabilities.fork ? "fork_unsupported" : undefined;
};

const reasonFor = async (
  settings: Settings,
  driver: Driver,
  surface: Surface,
  needs: SurfaceNeeds,
): Promise<SurfaceReason | undefined> => {
  const lacks = lacking(surface, needs);
  if (lacks !== undefined) return { id: surface.id, reason: lacks };
  const { usable } = await probeSurface(settings, driver, surface);
  if (usable.ok) return undefined;
  return {
    id: surface.id,
    reason: usable.reason,
    ...(usable.next_action === undefined ? {} : { next_action: usable.next_action }),
  };
};

const refuse = (driver: Driver, needs: SurfaceNeeds, reasons: readonly SurfaceReason[]) =>
  new Refusal(
    "unsupported",
    needs.wanted === undefined
      ? `No surface of the ${driver.id} harness can run this thread.`
      : `The ${driver.id} harness cannot run this thread on surface "${needs.wanted}".`,
    {
      next_action: "Call harnesses() for each surface's state, then change the call.",
      details: {
        harness: driver.id,
        ...(needs.wanted === undefined ? {} : { surface: needs.wanted }),
        surfaces: reasons,
      },
    },
  );

/**
 * The surface a new thread runs on for good: the first, in the driver's order, that is located,
 * usable and offers what the call needs. A thread asked for on one surface gets that one or a
 * refusal naming every surface's reason; nothing else ever picks a surface.
 */
export const chooseSurface = async (
  settings: Settings,
  driver: Driver,
  needs: SurfaceNeeds,
): Promise<Surface> => {
  const all = surfacesOf(driver);
  const reasons: SurfaceReason[] = [];
  for (const surface of all) {
    // A surface the call did not ask for is never probed: its check may open a server.
    if (needs.wanted !== undefined && needs.wanted !== surface.id) {
      reasons.push({ id: surface.id, reason: "not_requested" });
      continue;
    }
    const reason = await reasonFor(settings, driver, surface, needs);
    if (reason === undefined) return surface;
    reasons.push(reason);
  }
  // A driver that declares no surfaces keeps its own fields whatever is missing, so its create
  // and its first turn refuse as they always did. A driver that declares surfaces has said what
  // each can do: only a create that runs nothing now (no prompt, nothing forced) may record its
  // own code, where such a thread always ran, and never a shared server this client may not reach.
  const [only] = all;
  if (driver.surfaces === undefined && only !== undefined && needs.wanted === undefined) {
    return only;
  }
  const legacy = all.find((surface) => surface.id === legacySurface(driver));
  const idle = !needs.prompted && !needs.fork && needs.wanted === undefined;
  const reachable = legacy?.shared_server !== true || !settings.env_given;
  if (idle && legacy !== undefined && reachable && lacking(legacy, needs) === undefined) {
    return legacy;
  }
  throw refuse(driver, needs, reasons);
};
