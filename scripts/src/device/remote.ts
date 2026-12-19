import { hostname } from "node:os";
import type { CreateParams } from "../core/create-params.ts";
import type { Settings } from "../core/env.ts";
import { callerOrigin } from "../core/origin.ts";
import type { Refusal } from "../core/result.ts";
import { transportOf } from "./reach.ts";

import { ENV_CARRIED, HANDED_OPS } from "../ops/index.ts";
export { ENV_CARRIED, HANDED_OPS };

export { REMOTE_CLI, TOOL_PATH, FORWARDED_CALL } from "../link/exec.ts";
export { unavailable, type CallLimits, type SliceClock } from "../link/exec.ts";

/**
 * The parent the child on the device can read (this session, on this machine) and who creates
 * it, worked out here: the device cannot see the caller's environment.
 */
export const withParent = async (
  settings: Settings,
  params: CreateParams,
): Promise<CreateParams> => {
  const origin = params.origin ?? (await callerOrigin(settings, { via: transportOf(settings) }));
  const thread = settings.env["PI_SESSION_ID"];
  const automatic = params.parent === undefined || params.parent === "auto";
  if (!automatic || thread === undefined) return { ...params, origin };
  return { ...params, origin, parent: { thread, origin: hostname() } };
};

/** True when the device's skill predates `origin` and refused the create for carrying one. */
export const refusedOrigin = (error: Refusal): boolean => {
  const unknown = error.body.details?.["unknown"];
  return (
    error.body.code === "invalid_arguments" && Array.isArray(unknown) && unknown.includes("origin")
  );
};
