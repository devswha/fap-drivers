import { machineEnv } from "../core/env-secrets/machine-env.ts";
import type { Settings } from "../core/env-secrets/env.ts";
import type { Json } from "../core/disk/files.ts";
import { followThread } from "../core/calls/follow.ts";
import type { Result } from "../core/primitives/result.ts";
import { threadPath } from "../core/thread-store/store.ts";
import { locate } from "../core/thread-store/target.ts";
import { LOCAL } from "../device/reach.ts";
import { callOp, type ops } from "../ops/index.ts";
import type { Context } from "../ops/define.ts";
import { answered, type Link, type Subscribe } from "./link.ts";
import type { CallLimits } from "./exec.ts";
import { linkFailure, refusedStream } from "./outcome.ts";
import { scoped } from "./scope.ts";
import { hostSetting } from "../core/primitives/host-names.ts";
import { moveFoldersOnce } from "../core/thread-store/folder-move.ts";

export function localLink(
  settings: Settings,
  options: Partial<Omit<Context, "runtime" | "settings">> & { readonly strict?: boolean } = {},
) {
  const stop = new AbortController();
  const strict =
    options.strict ??
    (hostSetting(settings.env, "FAP_DRIVERS_LINK_STRICT") ??
      hostSetting(machineEnv(), "FAP_DRIVERS_LINK_STRICT")) === "1";
  const pass = <T>(value: T): T => (strict ? JSON.parse(JSON.stringify(value)) : value);
  // Once closed, a call answers link_closed and a new subscription refuses with it.
  // A client on the default state folder works where the move left it (core/thread-store/folder-move.ts).
  const moved = async (): Promise<Settings> =>
    settings.movesFolders === true
      ? { ...settings, stateDir: (await moveFoldersOnce(settings.home)).state }
      : settings;
  const closed = () => linkFailure(LOCAL, "not_reached", "link_closed", undefined, "local");
  function call<N extends keyof typeof ops>(
    op: N,
    params: Json,
    limits?: CallLimits,
  ): ReturnType<(typeof ops)[N]["invoke"]>;
  function call(op: string, params: Json, limits?: CallLimits): Promise<Result<Json>>;
  async function call(op: string, params: Json, limits?: CallLimits): Promise<Result<object>> {
    if (stop.signal.aborted) return { kind: "error", error: closed().body };
    limits?.signal?.throwIfAborted();
    const now = await moved();
    const { runtime } = await import("../device/client.ts");
    const ctx = { name: LOCAL, ...options, settings: now, runtime };
    return pass(await callOp(ctx, op, pass(params)));
  }
  async function* following({ signal, ...params }: Subscribe) {
    const request = pass(params);
    const now = await moved();
    const { record } = await locate(now, request.thread, request.all_scope);
    for await (const event of followThread(now, threadPath(now.stateDir, record.thread), {
      ...request,
      cursor: true,
      signal: signal ? AbortSignal.any([stop.signal, signal]) : stop.signal,
    }))
      yield pass(event);
  }
  return {
    call,
    hello: async () => {
      const { kind: _kind, ...hello } = answered(await call("hello", {}));
      return hello;
    },
    // The client's signal is taken when the subscription is asked for, as a pipe's is (selected.ts).
    subscribe: (params: Subscribe) =>
      stop.signal.aborted ? refusedStream(closed()) : following(scoped(settings, params)),
    close: () => {
      stop.abort();
      return Promise.resolve();
    },
  } satisfies Link;
}
