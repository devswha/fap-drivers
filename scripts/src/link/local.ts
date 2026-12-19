import type { Settings } from "../core/env.ts";
import type { Json } from "../core/files.ts";
import { followThread } from "../core/follow.ts";
import type { Result } from "../core/result.ts";
import { threadPath } from "../core/store.ts";
import { locate } from "../core/target.ts";
import { LOCAL } from "../device/reach.ts";
import { callOp, type ops } from "../ops/index.ts";
import type { Context } from "../ops/define.ts";
import { answered, type Link, type Subscribe } from "./link.ts";
import type { CallLimits } from "./exec.ts";

export function localLink(
  settings: Settings,
  options: Partial<Omit<Context, "runtime" | "settings">> & { readonly strict?: boolean } = {},
) {
  const stop = new AbortController();
  const strict =
    options.strict ??
    (settings.env["OMO_HARNESS_LINK_STRICT"] ?? process.env["OMO_HARNESS_LINK_STRICT"]) === "1";
  const pass = <T>(value: T): T => (strict ? JSON.parse(JSON.stringify(value)) : value);
  function call<N extends keyof typeof ops>(
    op: N,
    params: Json,
    limits?: CallLimits,
  ): ReturnType<(typeof ops)[N]["invoke"]>;
  function call(op: string, params: Json, limits?: CallLimits): Promise<Result<Json>>;
  async function call(op: string, params: Json, limits?: CallLimits): Promise<Result<object>> {
    stop.signal.throwIfAborted();
    limits?.signal?.throwIfAborted();
    const { runtime } = await import("../device/client.ts");
    const ctx = { name: LOCAL, ...options, settings, runtime };
    return pass(await callOp(ctx, op, pass(params)));
  }
  return {
    call,
    hello: async () => {
      const { kind: _kind, ...hello } = answered(await call("hello", {}));
      return hello;
    },
    subscribe: async function* ({ signal, ...params }: Subscribe) {
      const request = pass(params);
      const { record } = await locate(settings, request.thread, request.all_scope);
      for await (const event of followThread(
        settings,
        threadPath(settings.stateDir, record.thread),
        {
          ...request,
          cursor: true,
          signal: signal ? AbortSignal.any([stop.signal, signal]) : stop.signal,
        },
      ))
        yield pass(event);
    },
    close: () => {
      stop.abort();
      return Promise.resolve();
    },
  } satisfies Link;
}
