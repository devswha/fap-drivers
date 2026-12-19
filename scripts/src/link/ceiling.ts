import {
  accessCovers,
  farAccessDenied,
  farPresetDenied,
  type Ceilings,
} from "../core/env-secrets/access.ts";
import { isRecord, type Json } from "../core/disk/files.ts";
import type { Refusal } from "../core/primitives/result.ts";
import { PRESETS } from "../driver-kit/capabilities.ts";
import { opOf } from "../ops/index.ts";

// The caller's half of a host's ceilings: what the far host's hello reported, checked before a
// call is sent, the way an op its hello did not list is refused (link/record.ts unsupportedOp).
// The far host checks the same call again on arrival; this saves the trip and says so plainly.
// A host that reported no ceilings (one from before them) is not judged here.

const texts = (value: unknown): readonly string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];

export const beyondCeiling = (
  device: string,
  op: string,
  params: Json,
  far: Partial<Ceilings>,
): Refusal | undefined => {
  const needed = opOf(op)?.access;
  if (needed !== undefined && far.access !== undefined && !accessCovers(far.access, needed)) {
    return farAccessDenied(device, op, needed, far.access);
  }
  if (op !== "thread_create" || far.preset_ceiling === undefined || !isRecord(params)) {
    return undefined;
  }
  // A create that names no preset gets the far host's own default, which it keeps under its
  // ceiling; the arguments that could step around a preset are judged either way.
  const named = PRESETS.find((preset) => preset === params["permission_preset"]);
  return farPresetDenied(device, far.preset_ceiling, {
    preset: named ?? far.preset_ceiling,
    extra_args: texts(params["extra_args"]),
    checks: Array.isArray(params["checks"]) ? params["checks"] : [],
  });
};
