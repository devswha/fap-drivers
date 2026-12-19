import type { Settings } from "../core/env.ts";
import type { Json } from "../core/files.ts";
import type { EventsParams } from "../core/follow.ts";
import type { ThreadEvent } from "../core/progress.ts";
import { Refusal, type Result } from "../core/result.ts";
import { LOCAL } from "../device/reach.ts";
import type { CallLimits } from "./exec.ts";
import type { ExecClock } from "./gate.ts";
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
  readonly access: "full";
  readonly preset_ceiling: "full-access";
  readonly skill_head?: string;
  /** The host's stored id; absent from a host whose skill predates it. */
  readonly host_id?: string;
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
export function linkTo(settings: Settings, device: string, options?: ExecClock): Link;
/** This machine's link, or the link to another machine over the route its caller takes. */
export function linkTo(
  settings: Settings,
  device: string,
  options?: Parameters<typeof localLink>[1] & ExecClock,
): Link {
  return device === LOCAL ? localLink(settings, options) : selectedLink(settings, device, options);
}
