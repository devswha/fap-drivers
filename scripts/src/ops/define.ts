import type { Op as SurfaceOp } from "../../vendor/surface/index.ts";
import { accessCovers, accessDenied, readCeilings } from "../core/env-secrets/access.ts";
import type { Settings } from "../core/env-secrets/env.ts";
import type { Json } from "../core/disk/files.ts";
import { admitAsync } from "../core/calls/handed.ts";
import { withoutSecrets } from "../core/env-secrets/mcp-servers.ts";
import { Refusal, settle, type Result } from "../core/primitives/result.ts";
import type { runtime } from "../device/client.ts";
import type { FleetParams } from "../device/fleet.ts";
import type { Op as Mutation } from "../device/omo-outcome.ts";
import { parseInput, type Parsed } from "./parse.ts";

export type Context = {
  readonly runtime: typeof runtime;
  readonly settings: Settings;
  readonly name: string;
  readonly bound?: boolean;
  readonly top?: boolean;
  readonly clock?: Pick<FleetParams, "now" | "timer">;
};

// The library's op (vendor/surface) is a description and an input schema; a registry op adds what
// the reach and the outcome table read, and runs in a context. Whether it is internal stays in its
// type, which is how the SDK's typed client leaves internal calls out.
type Spec<N extends string, I extends object, X extends boolean> = Pick<
  SurfaceOp<I, unknown>,
  "description" | "input"
> & {
  readonly name: N;
  readonly access: "read" | "operate" | "full";
  readonly retry: "read" | "write";
  readonly mutation: Mutation | null;
  readonly carries: "env" | "env_given" | "both" | "neither";
  readonly internal: X;
  /** Only for a call that refuses more than its schema says; any other is read by `parseInput`. */
  readonly parse?: (json: Json) => Parsed<I>;
  /**
   * The field whose MCP secrets are taken out of the arguments before anything reads them, and
   * handed over instead (core/env-secrets/mcp-servers.ts): admission, parsing and every write see names only.
   */
  readonly secrets?: "mcp_servers" | "mcp_values";
};

export type Op<
  N extends string,
  I extends object,
  R extends object,
  X extends boolean = boolean,
> = Spec<N, I, X> & {
  readonly parse: (json: Json) => Parsed<I>;
  readonly invoke: (ctx: Context, json: Json) => Promise<Result<R>>;
};

// Admission inspects the original arguments. Addressed calls also parse under their selection
// lease, so give the dispatch boundary the parser rather than running it before admission.
// Every face (the SDK, the command line, the MCP server, a link's far end) reaches an op through
// this invoke, so the host's access ceiling (core/env-secrets/access.ts) is checked here and nowhere else.
export function operation<
  const N extends string,
  I extends object,
  R extends object,
  const X extends boolean,
>(
  spec: Spec<N, I, X>,
  dispatch: (ctx: Context, parse: () => Parsed<I>, input: Json) => Promise<Result<R>>,
): Op<N, I, R, X> {
  const read = spec.parse ?? ((json: Json) => parseInput(spec.input, json));
  return {
    ...spec,
    parse: read,
    invoke: async (ctx, json) => {
      const ceilings = await readCeilings(ctx.settings);
      if (!accessCovers(ceilings.access, spec.access)) {
        return { kind: "error", error: accessDenied(ceilings, spec.name, spec.access).body };
      }
      const secrets = spec.secrets;
      if (secrets === undefined) return dispatch(ctx, () => read(json), json);
      let held: ReturnType<typeof withoutSecrets>;
      try {
        held = withoutSecrets(secrets, json);
      } catch (error) {
        if (error instanceof Refusal) return { kind: "error", error: error.body };
        throw error;
      }
      const settings = { ...ctx.settings, mcp_handed: held.handed };
      return dispatch({ ...ctx, settings }, () => read(held.json), held.json);
    },
  };
}

export function define<
  const N extends string,
  I extends object,
  R extends object,
  const X extends boolean,
>(spec: Spec<N, I, X>, execute: (ctx: Context, params: Parsed<I>) => Promise<R>) {
  return operation<N, I, R, X>(spec, (ctx, parse, input) =>
    settle(() => {
      const run = () => execute(ctx, parse());
      return spec.carries === "neither" || spec.internal
        ? run()
        : admitAsync(ctx.settings, [ctx.name, input], run);
    }),
  );
}
