// Separate entry point for trusted local terminal applications. These calls
// are never exposed as FAP operations, agent tools or remote Link methods.
import type { Json } from "./src/core/disk/files.ts";
import { borrowedObserver } from "./src/bridges/borrowed-terminal.ts";
import { isThreadId } from "./src/core/primitives/ids.ts";
import type { TerminalRef } from "./src/core/views/views.ts";
import { notifications, type TerminalFrame } from "./src/core/fleet/hc-channel.ts";
import { AUTOMATIC_INPUT, DATA, FACTS, FOCUS, RESIZE } from "./src/core/fleet/hc-frames.ts";
import type { HcCall, HcRpcOptions } from "./src/core/fleet/hc-rpc.ts";
import { isHcResult, openSession } from "./src/core/fleet/hc-session.ts";
import type { AttachResult, Display, HcMethods, Terminal } from "./src/core/fleet/hc-types.ts";

export { HcRpcError } from "./src/core/fleet/hc-rpc.ts";
export { existingHcSocket } from "./src/core/fleet/hc-socket.ts";
export type { Notification, TerminalFrame } from "./src/core/fleet/hc-channel.ts";
export type { HcMethods, Terminal } from "./src/core/fleet/hc-types.ts";

type Attach = HcMethods["terminal.attach"]["params"];
type Confirm = (current: Terminal) => boolean | Promise<boolean>;

export type HcAttachment = {
  readonly result: AttachResult;
  readonly observing: boolean;
  readonly frames: AsyncIterable<TerminalFrame>;
  readonly closed: Promise<Json | null>;
  write(data: string | Uint8Array): void;
  resize(cols: number, rows: number): void;
  focus(focused: boolean): void;
  facts(display: Display): void;
  answer(bytes: Uint8Array): void;
  close: () => Promise<void>;
  handoff(options: { observe: boolean; confirm: Confirm }): Promise<HcAttachment>;
};

function checkGrid(cols: number, rows: number) {
  if (![cols, rows].every((n) => Number.isInteger(n) && n > 0 && n <= 65535))
    throw new RangeError("Invalid hc grid");
}

const identity = (t: Terminal) =>
  JSON.stringify([
    t.address,
    t.created_ms,
    t.pid,
    t.identity,
    t.labels["fap.thread"],
    t.labels["fap.instance"],
  ]);

/** Connect to a running core. The caller chooses the socket and owns the session lifetime. */
export async function connectHc(socketPath: string, options: HcRpcOptions = {}) {
  const session = await openSession(socketPath, options);
  const core = session.info.core.id;
  const automatic = session.info.features.includes("automatic_input");

  async function call<M extends HcCall>(
    method: M,
    params: HcMethods[M]["params"],
    timeoutMs?: number,
  ): Promise<HcMethods[M]["result"]> {
    const { result } = await session.request(method, params, false, timeoutMs);
    if (!isHcResult(method, result)) throw new Error("Malformed hc result for " + method);
    return result;
  }

  async function attach(params: Attach, expected?: string): Promise<HcAttachment> {
    const observing = params.observe !== false;
    checkGrid(params.cols, params.rows);
    const request = { ...params, observe: observing };
    const { channel, result } = await session.request("terminal.attach", request, true);
    if (!channel) throw new Error("Missing hc attach channel");
    if (!isHcResult("terminal.attach", result) || result.terminal.state !== "live") {
      await channel.close();
      throw new Error("Invalid hc terminal identity");
    }
    const terminal = result.terminal;
    const pin = identity(terminal);
    if (expected !== undefined && pin !== expected) {
      await channel.close();
      throw new Error("hc terminal changed during attach");
    }
    if (observing && request.resize_notifications && !result.resize_notifications) {
      await channel.close();
      throw new Error("hc did not confirm resize notifications");
    }
    const address = terminal.address;
    const canAnswer = automatic && result.automatic_input;
    const write = (kind: number, data: Uint8Array) => {
      if (observing) throw new Error("Observing an hc terminal is read-only");
      channel.write(kind, data);
    };
    const close = () => channel.close();
    return {
      result,
      observing,
      frames: channel.frames(),
      closed: channel.closed,
      close,
      write: (data) => write(DATA, typeof data === "string" ? Buffer.from(data) : data),
      resize(cols, rows) {
        checkGrid(cols, rows);
        const grid = Buffer.alloc(4);
        grid.writeUInt16LE(cols);
        grid.writeUInt16LE(rows, 2);
        write(RESIZE, grid);
      },
      focus: (value) => write(FOCUS, Buffer.from([value ? 1 : 0])),
      facts: (display) => write(FACTS, Buffer.from(JSON.stringify(display))),
      answer: (data) => write(canAnswer ? AUTOMATIC_INPUT : DATA, data),
      async handoff({ observe, confirm }) {
        // Only the owner can establish that other controllers stopped and
        // that the native conversation is still the one the person selected.
        if (typeof observe !== "boolean" || typeof confirm !== "function")
          throw new Error("An explicit hc handoff is required");
        if (!channel.active) throw new Error("hc attachment already released");
        await close();
        if (await channel.closed) throw new Error("hc terminal ended during handoff");
        const current = await call("terminal.get", { terminal: address });
        if (current.state !== "live" || identity(current) !== pin || !(await confirm(current)))
          throw new Error("hc handoff not confirmed");
        return attach(
          {
            ...request,
            terminal: address,
            cols: current.cols,
            rows: current.rows,
            observe,
            resize_notifications: observe && !!request.resize_notifications,
          },
          pin,
        );
      },
    };
  }

  /** A local thread reference can locate a read-only stream. It grants no input rights. */
  async function observeThread(view: {
    readonly thread: string;
    readonly terminal_ref?: TerminalRef;
  }) {
    const { thread, terminal_ref: ref } = view;
    if (
      !isThreadId(thread) ||
      ref?.provider !== "herdr-core" ||
      !/^t[0-9a-z]+$/.test(ref.terminal_id) ||
      !isThreadId(ref.instance_id)
    )
      throw new Error("A local hc terminal reference is required");
    const { terminal_id: address, instance_id: instance } = ref;
    const current = await call("terminal.get", { terminal: address });
    const grant =
      ref.ownership === "borrowed"
        ? await borrowedObserver(thread, core, instance, current)
        : undefined;
    const matches =
      ref.ownership === "borrowed"
        ? grant !== undefined && !grant.aborted
        : current.labels["fap.thread"] === thread && current.labels["fap.instance"] === instance;
    if (current.address !== address || current.state !== "live" || !matches)
      throw new Error("Stale hc terminal reference");
    const { result, frames, closed, close } = await attach(
      {
        terminal: address,
        rows: current.rows,
        cols: current.cols,
        observe: true,
        resize_notifications: true,
      },
      identity(current),
    );
    if (grant) {
      const verified = await borrowedObserver(thread, core, instance, result.terminal);
      if (verified !== grant || grant.aborted) {
        await close();
        throw new Error("Stale borrowed terminal");
      }
      const detach = () => {
        void close().catch(() => undefined);
      };
      grant.addEventListener("abort", detach, { once: true });
      void closed.then(() => grant.removeEventListener("abort", detach));
    }
    return { result, frames, closed, close };
  }

  async function subscribe(filter: HcMethods["events.subscribe"]["params"] = {}) {
    const { channel, result } = await session.request("events.subscribe", filter, true);
    if (!channel) throw new Error("Missing hc events channel");
    if (!isHcResult("events.subscribe", result)) {
      await channel.close();
      throw new Error("Invalid hc event snapshot");
    }
    return {
      snapshot: result,
      events: notifications(channel),
      closed: channel.closed,
      close: () => channel.close(),
    };
  }
  return {
    hello: session.info,
    call,
    subscribe,
    observeThread,
    attach: (params: Attach) => attach(params),
    close: session.close,
  };
}
export type HcClient = Awaited<ReturnType<typeof connectHc>>;
