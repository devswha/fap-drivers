import { renameThread, setModel, setReasoning } from "../core/calls/manage.ts";
import type { Route } from "../device/route.ts";
import { unlessLost } from "../device/tools-route.ts";
import {
  renameWithTools,
  setModelWithTools,
  setReasoningWithTools,
} from "../device/tools-updates.ts";
import { operation, type Context } from "./define.ts";
import { inputs } from "./fields.ts";

// The calls that change a thread's settings (its name, model, reasoning level): each answers
// `updated` from wherever it ran, and each repeats under the update policy of its own name.
export function threadUpdateOps() {
  const write = { access: "operate", retry: "write", internal: false } as const;

  const updated = (ctx: Context, op: string) => (r: Route, p: object) =>
    ctx.runtime.forward(ctx.settings, r, op, p, (a) =>
      ctx.runtime.decodeAs("updated", r.device, a),
    );

  const thread_rename = operation(
    {
      ...write,
      name: "thread_rename",
      description: "Change a thread's name or alias.",
      input: inputs.thread_rename,
      mutation: "rename",
      carries: "neither",
    },
    (ctx, parse, input) =>
      ctx.runtime.routesFor(ctx.settings, ctx.name, ctx.bound)(
        parse,
        (p, place) => renameThread(place, p),
        updated(ctx, "thread_rename"),
        (r, p) => unlessLost("rename", () => renameWithTools(ctx.settings, r, p)),
        ctx.runtime.updatePolicy("thread_rename"),
        input,
      ),
  );
  const thread_set_model = operation(
    {
      ...write,
      name: "thread_set_model",
      description: "Change a thread's model.",
      input: inputs.thread_set_model,
      mutation: "set_model",
      carries: "env",
    },
    (ctx, parse, input) =>
      ctx.runtime.routesFor(ctx.settings, ctx.name, ctx.bound)(
        parse,
        (p, place) => setModel(place, p),
        updated(ctx, "thread_set_model"),
        (r, p) => unlessLost("set_model", () => setModelWithTools(ctx.settings, r, p)),
        ctx.runtime.updatePolicy("thread_set_model"),
        input,
      ),
  );
  const thread_set_reasoning = operation(
    {
      ...write,
      name: "thread_set_reasoning",
      description: "Change a thread's reasoning level.",
      input: inputs.thread_set_reasoning,
      mutation: "set_reasoning",
      carries: "env",
    },
    (ctx, parse, input) =>
      ctx.runtime.routesFor(ctx.settings, ctx.name, ctx.bound)(
        parse,
        (p, place) => setReasoning(place, p),
        updated(ctx, "thread_set_reasoning"),
        (r, p) => unlessLost("set_reasoning", () => setReasoningWithTools(ctx.settings, r, p)),
        ctx.runtime.updatePolicy("thread_set_reasoning"),
        input,
      ),
  );
  return { thread_rename, thread_set_model, thread_set_reasoning };
}
