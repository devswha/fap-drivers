import { parseContent, requiredPrompt } from "../core/content.ts";
import { heldValueNames } from "../core/mcp-servers.ts";
import type { Json } from "../core/files.ts";
import { listThreads, renameThread, setModel, setReasoning } from "../core/manage.ts";
import { readThread } from "../core/reading.ts";
import { retractTurn } from "../core/retract.ts";
import { sendMessage } from "../core/send.ts";
import { closeThread, interruptThread } from "../core/stop.ts";
import { parseAddress } from "../core/target.ts";
import { endSelection } from "../core/writers.ts";
import { LOCAL } from "../device/reach.ts";
import type { Route } from "../device/route.ts";
import {
  closeWithTools,
  interruptWithTools,
  readWithTools,
  sendWithTools,
  toolsMessage,
} from "../device/tools-calls.ts";
import { refuseRetract, unlessLost } from "../device/tools-route.ts";
import {
  renameWithTools,
  setModelWithTools,
  setReasoningWithTools,
} from "../device/tools-updates.ts";
import { createOp } from "./create.ts";
import { define, operation, type Context } from "./define.ts";
import { inputs } from "./fields.ts";
import { parseRead, readOnly, viewRead } from "./read-view.ts";
import { parseInput } from "./parse.ts";

// A send names its message as text or as content blocks, and never both; the blocks are read here,
// so a send to another machine is refused before it travels.
const sendParams = (json: Json) => {
  const given = parseInput(inputs.thread_send, json);
  // The values arrive already taken out (ops/define.ts): each names a server and a pair.
  if (given.mcp_values !== undefined) heldValueNames(given.mcp_values);
  const params =
    given.content === undefined ? given : { ...given, content: parseContent(given.content) };
  requiredPrompt(params.message, params.content);
  return params;
};

export function threadOps() {
  const read = {
    access: "read",
    retry: "read",
    mutation: null,
    carries: "neither",
    internal: false,
  } as const;
  const write = { access: "operate", retry: "write", internal: false } as const;

  const thread_list = define(
    {
      ...read,
      name: "thread_list",
      description: "List threads in scope.",
      input: inputs.thread_list,
    },
    async ({ settings, name, runtime, top }, params) => {
      if (top) return runtime.listKnown(settings, params);
      const device = runtime.reachOf(await runtime.resolveMachine(settings, name));
      return device === LOCAL
        ? listThreads(settings, params)
        : runtime.listOnDevice(settings, device, params);
    },
  );
  const thread_receipt = define(
    {
      ...read,
      name: "thread_receipt",
      description: "Look up the receipt for a keyed mutation.",
      input: inputs.thread_receipt,
      carries: "both",
      internal: true,
    },
    ({ settings, runtime }, params) => runtime.lookupReceipt(settings, params),
  );

  const thread_read = operation(
    {
      ...read,
      name: "thread_read",
      description: "Read a thread.",
      input: inputs.thread_read,
      parse: parseRead,
    },
    ({ settings, name, bound, runtime }, parse) =>
      runtime.routesFor(settings, name, bound)(
        parse,
        async (p, place) => {
          endSelection(settings.stateDir);
          return viewRead(await readThread(place, readOnly(p)), p);
        },
        (r, p) =>
          runtime.forward(settings, r, "thread_read", readOnly(p), (a) =>
            viewRead(runtime.decodeRead(r.device, a, parseAddress(p.thread).device), p),
          ),
        (r, p) => readWithTools(settings, r, p),
      ),
  );
  const thread_send = operation(
    {
      ...write,
      name: "thread_send",
      description: "Send a message to a thread.",
      input: inputs.thread_send,
      parse: sendParams,
      mutation: "send",
      carries: "both",
      secrets: "mcp_values",
    },
    ({ settings, name, bound, runtime }, parse, input) =>
      runtime.routesFor(settings, name, bound)(
        parse,
        (p, place) => sendMessage(place, p),
        (r, p) =>
          runtime.forward(settings, r, "thread_send", p, (a) =>
            runtime.decodeSent(r.device, a, parseAddress(p.thread).device),
          ),
        (r, p) => {
          const message = toolsMessage(p);
          return unlessLost("send", () => sendWithTools(settings, r, p, message));
        },
        runtime.sentPolicy,
        input,
      ),
  );
  const thread_interrupt = operation(
    {
      ...write,
      name: "thread_interrupt",
      description: "Interrupt a thread's active turn.",
      input: inputs.thread_interrupt,
      mutation: "interrupt",
      carries: "both",
    },
    ({ settings, name, bound, runtime }, parse, input) =>
      runtime.routesFor(settings, name, bound)(
        parse,
        (p, place) => interruptThread(place, p),
        (r, p) =>
          runtime.forward(settings, r, "thread_interrupt", p, (a) =>
            runtime.decodeAs("interrupted", r.device, a),
          ),
        (r, p) => unlessLost("interrupt", () => interruptWithTools(settings, r, p)),
        undefined,
        input,
      ),
  );
  const thread_retract = operation(
    {
      ...write,
      name: "thread_retract",
      description: "Withdraw a queued message before its turn starts.",
      input: inputs.thread_retract,
      mutation: "retract",
      carries: "neither",
    },
    ({ settings, name, bound, runtime }, parse, input) =>
      runtime.routesFor(settings, name, bound)(
        parse,
        (p, place) => retractTurn(place, p),
        (r, p) =>
          runtime.forward(settings, r, "thread_retract", p, (a) =>
            runtime.decodeAs("retracted", r.device, a),
          ),
        (r) => refuseRetract(r),
        runtime.retractPolicy,
        input,
      ),
  );
  const thread_close = operation(
    {
      ...write,
      name: "thread_close",
      description: "Close a thread.",
      input: inputs.thread_close,
      mutation: "close",
      carries: "env",
    },
    ({ settings, name, bound, runtime }, parse, input) =>
      runtime.routesFor(settings, name, bound)(
        parse,
        (p, place) => closeThread(place, p),
        (r, p) => runtime.closeOnDevice(settings, r, p),
        (r, p) => unlessLost("close", () => closeWithTools(settings, r, p)),
        undefined,
        input,
      ),
  );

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
  return {
    thread_receipt,
    thread_create: createOp(),
    thread_send,
    thread_interrupt,
    thread_retract,
    thread_set_model,
    thread_set_reasoning,
    thread_close,
    thread_list,
    thread_read,
    thread_rename,
  };
}
