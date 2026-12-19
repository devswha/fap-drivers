import { hostname } from "node:os";
import type { CreateParams } from "../core/create/create-params.ts";
import type { Settings } from "../core/env-secrets/env.ts";
import { callerOrigin } from "../core/thread-store/origin.ts";
import type { Refusal } from "../core/primitives/result.ts";
import { recordedTransport } from "./reach.ts";

import { ENV_CARRIED, HANDED_OPS } from "../ops/index.ts";
export { ENV_CARRIED, HANDED_OPS };

export { REMOTE_CLI, TOOL_PATH } from "../link/exec.ts";
export { unavailable, type CallLimits } from "../link/exec.ts";

/**
 * The parent the child on the device can read (this session, on this machine) and who creates
 * it, worked out here: the device cannot see the caller's environment.
 */
export const withParent = async (
  settings: Settings,
  params: CreateParams,
): Promise<CreateParams> => {
  const origin =
    params.origin ?? (await callerOrigin(settings, { via: recordedTransport(settings) }));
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
