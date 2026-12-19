import { defaultPreset, takesContent, type Preset } from "../../driver-kit/capabilities.ts";
import type { Driver, Surface } from "../../driver-kit/contract.ts";
import { implicitDefault, legacySurface, surfacesOf } from "../../driver-kit/surfaces.ts";
import { contentNeeds } from "../content/content.ts";
import type { CreateInput } from "./create-params.ts";
import { asProbed, probeSurface } from "../drivers/drivers.ts";
import type { Settings } from "../env-secrets/env.ts";
import { serversOf, transportsOf, type McpTransport } from "../env-secrets/mcp-servers.ts";
import { Refusal } from "../primitives/result.ts";
import { threadPrompt } from "../content/system-prompt.ts";

/** What a create needs of a surface, beyond being located and usable. */
export type SurfaceNeeds = {
  /** The preset the call named; without one each surface is judged by its own default. */
  readonly preset?: string;
  /** The host's preset ceiling, which a surface's default is kept under (core/env-secrets/access.ts). */
  readonly ceiling?: Preset;
  readonly reasoning?: string;
  readonly fork: boolean;
  /** The create adopts one of the agent's own sessions, so the surface must resume one. */
  readonly adopt: boolean;
  /** The create carries a first message, so it must run now on a surface that can. */
  readonly prompted: boolean;
  /** The block types beyond text and links that first message holds. */
  readonly content: readonly string[];
  /** The one surface the call asked for, or a fork's source surface. */
  readonly wanted?: string;
  /** Only a create that explicitly accepts native settings may use a human-operated terminal. */
  readonly interactive?: boolean;
  /** The MCP transports the thread's servers use: each must be one the agent takes. */
  readonly mcp: readonly McpTransport[];
  /** The mode of the thread's system prompt, which the agent must take. */
  readonly system_prompt?: "append" | "override";
  /** The thread names add_dirs, which the agent must be able to be told. */
  readonly add_dirs: boolean;
};

export type SurfaceReason = {
  readonly id: string;
  readonly reason: string;
  readonly next_action?: string;
};

export const needsOf = (input: CreateInput, wanted: string | undefined): SurfaceNeeds => ({
  ...(input.permission_preset === undefined ? {} : { preset: input.permission_preset }),
  interactive:
    input.surface !== undefined &&
    input.requests === "wait" &&
    input.permission_preset === "full-access" &&
    input.session === undefined &&
    !input.extra_args?.length &&
    !input.checks?.length &&
    input.config === undefined &&
    input.model === undefined,
  fork: input.fork_from !== undefined,
  adopt: input.session !== undefined,
  prompted: input.prompt !== undefined || input.content !== undefined,
  content: contentNeeds(input.content),
  ...(input.reasoning === undefined ? {} : { reasoning: input.reasoning }),
  ...(wanted === undefined ? {} : { wanted }),
  mcp: transportsOf(serversOf(input)),
  ...(input.system_prompt === undefined
    ? {}
    : { system_prompt: threadPrompt(input.system_prompt).mode }),
  add_dirs: (input.add_dirs ?? []).length > 0,
});

// What a session open would carry that the agent did not advertise: refused, never dropped.
const openingLack = (capabilities: Surface["capabilities"], needs: SurfaceNeeds) => {
  if (needs.mcp.some((transport) => !(capabilities.mcp ?? []).includes(transport)))
    return "mcp_unsupported";
  if (
    needs.system_prompt !== undefined &&
    !(capabilities.system_prompt ?? []).includes(needs.system_prompt)
  )
    return "system_prompt_unsupported";
  return needs.add_dirs && capabilities.add_dirs === false ? "add_dirs_unsupported" : undefined;
};

const lacking = (surface: Surface, needs: SurfaceNeeds): string | undefined => {
  const { capabilities } = surface;
  const wanted = needs.preset ?? defaultPreset(capabilities, needs.ceiling);
  if (!capabilities.presets.some((preset) => preset === wanted)) return "preset_unsupported";
  if (
    needs.reasoning !== undefined &&
    !capabilities.reasoning.some((level) => level === needs.reasoning)
  ) {
    return "reasoning_unsupported";
  }
  if (needs.content.some((type) => !takesContent(capabilities, type))) {
    return "content_unsupported";
  }
  if (needs.adopt && !capabilities.resume) return "adopt_unsupported";
  const opening = openingLack(capabilities, needs);
  if (opening !== undefined) return opening;
  return needs.fork && !capabilities.fork ? "fork_unsupported" : undefined;
};

const reasonFor = async (
  settings: Settings,
  driver: Driver,
  surface: Surface,
  needs: SurfaceNeeds,
): Promise<Surface | SurfaceReason> => {
  if (
    surface.capabilities.interactive_terminal &&
    (!needs.interactive || needs.wanted !== surface.id)
  ) {
    return {
      id: surface.id,
      reason: "interactive_terminal_opt_in",
      next_action:
        'Select this surface explicitly with permission_preset "full-access" and requests "wait". Leave session, extra_args, config, checks and model out. Answer prompts in the terminal.',
    };
  }
  const lacks = lacking(surface, needs);
  if (lacks !== undefined) return { id: surface.id, reason: lacks };
  const probed = await probeSurface(settings, driver, surface);
  const { usable } = probed;
  if (!usable.ok) {
    return {
      id: surface.id,
      reason: usable.reason,
      ...(usable.next_action === undefined ? {} : { next_action: usable.next_action }),
    };
  }
  // A probing surface's own capabilities are the most it can offer; its agent's answer decides.
  const found = asProbed(surface, probed);
  const short = lacking(found, needs);
  return short === undefined ? found : { id: surface.id, reason: short };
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
    const judged = await reasonFor(settings, driver, surface, needs);
    if ("open" in judged) return judged;
    reasons.push(judged);
  }
  // A driver that declares no surfaces keeps its own fields whatever is missing, so its create
  // and its first turn refuse as they always did. A driver that declares surfaces has said what
  // each can do: only a create that runs nothing now (no prompt, nothing forced) may record its
  // own code, where such a thread always ran, and never a shared server this client may not reach.
  const [only] = all;
  if (implicitDefault(driver) && only !== undefined && needs.wanted === undefined) {
    const opening = openingLack(only.capabilities, needs);
    if (opening === undefined) return only;
    throw refuse(driver, needs, [{ id: only.id, reason: opening }]);
  }
  const legacy = all.find((surface) => surface.id === legacySurface(driver));
  const idle = !needs.prompted && !needs.fork && needs.wanted === undefined;
  const reachable = legacy?.shared_server !== true || !settings.env_given;
  if (
    idle &&
    legacy !== undefined &&
    !legacy.capabilities.interactive_terminal &&
    reachable &&
    lacking(legacy, needs) === undefined
  ) {
    return legacy;
  }
  throw refuse(driver, needs, reasons);
};
