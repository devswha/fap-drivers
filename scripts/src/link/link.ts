import type { Access } from "../core/env-secrets/access.ts";
import type { Settings } from "../core/env-secrets/env.ts";
import type { Preset } from "../driver-kit/capabilities.ts";
import type { Json } from "../core/disk/files.ts";
import type { EventsParams } from "../core/calls/follow.ts";
import type { ThreadEvent } from "../core/events/progress.ts";
import type { Vocabulary } from "../core/events/vocabulary.ts";
import { Refusal, type Result } from "../core/primitives/result.ts";
import { LOCAL } from "../device/reach.ts";
import { gatedLink } from "../lane/env-gate.ts";
import type { CallLimits, ExecOptions } from "./exec.ts";
import { localLink } from "./local.ts";
import { selectedLink } from "./selected.ts";

export type Subscribe = EventsParams & {
  readonly signal?: AbortSignal;
  readonly byId?: boolean;
};
export type Delivered = ThreadEvent | { readonly kind: "cursor"; readonly seq: number };

export type Hello = {
  readonly link: 1;
  readonly ops: readonly string[];
  /** The highest access level of an op the host answers (core/env-secrets/access.ts). */
  readonly access: Access;
  /** The most permissive preset a thread the host runs may have. */
  readonly preset_ceiling: Preset;
  readonly skill_head?: string;
  /** The host's stored id; absent from a host whose skill predates it. */
  readonly host_id?: string;
  /** The event vocabularies its `events` serves; absent from a host that serves only today's (1). */
  readonly vocabularies?: readonly Vocabulary[];
  readonly secrets?: boolean;
};
export type Link = {
  readonly hello: () => Promise<Hello | { readonly legacy: true }>;
  readonly call: (op: string, params: Json, options?: CallLimits) => Promise<Result<Json>>;
  readonly subscribe: (params: Subscribe) => AsyncIterable<Delivered>;
  readonly close: () => Promise<void>;
};

export function answered<T extends object>(reply: Result<T>) {
  if (reply.kind === "error") throw new Refusal(reply.error.code, reply.error.message, reply.error);
  return reply;
}

export function linkTo(
  settings: Settings,
  device: typeof LOCAL,
  options?: Parameters<typeof localLink>[1],
): ReturnType<typeof localLink>;
export function linkTo(settings: Settings, device: string, options?: ExecOptions): Link;
/** This machine's link, or the link to another machine over the route its caller takes. */
export function linkTo(
  settings: Settings,
  device: string,
  options?: Parameters<typeof localLink>[1] & ExecOptions,
): Link {
  // Every call to another machine passes connect({ check_env })'s gate (lane/env-gate.ts).
  return device === LOCAL
    ? localLink(settings, options)
    : gatedLink(settings, device, selectedLink(settings, device, options));
}
