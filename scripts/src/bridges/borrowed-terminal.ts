// An owner is a live local application, never a terminal address from an op or
// a serialized grant. A different process can read the transcript but cannot
// recreate the writer. The recorded surface has no launch or PTY cleanup path.
import { readRecord, type ThreadRecord } from "../core/thread-store/store.ts";
import type { Settings } from "../core/env-secrets/env.ts";
import { accessCovers, readCeilings } from "../core/env-secrets/access.ts";
import { Refusal } from "../core/primitives/result.ts";
import type { ThreadView } from "../core/views/views.ts";
import type { Conversation, Surface, TurnInput, TurnOutcome } from "../driver-kit/contract.ts";
import type { Terminal } from "../core/fleet/hc-types.ts";

export const BORROWED = "terminal-borrowed";
export const isBorrowed = (record: ThreadRecord) =>
  record.driver.origin === "builtin" && record.surface === BORROWED;

export type TerminalOwner = {
  /** Return the terminal and native conversation currently selected by the owner.
   * Return undefined if the harness, workspace or user permission is unconfirmed. */
  inspect: () => Promise<Selection | undefined>;
  /** The application's single input gate. Check the selection and signal again
   * at the write. Settle only after all pending input has drained. */
  dispatch: (request: {
    terminal: Terminal;
    conversation: string;
    thread: string;
    turn_id: string;
    message: string;
    signal: AbortSignal;
  }) => Promise<string>;
};

export type Selection = {
  readonly core_id: string;
  readonly harness: "agy" | "codex" | "claude";
  readonly terminal: Terminal;
  readonly conversation: string;
};
export const available = (t: Terminal) => t.status?.state === "idle" || t.status?.state === "done";

export const identity = (t: Terminal) =>
  JSON.stringify([
    t.address,
    t.created_ms,
    t.pid,
    t.identity,
    t.foreground?.pid,
    t.foreground?.cwd ?? t.cwd,
  ]);

const bindings = new Map<string, ReturnType<typeof binding>>();
const refused = () => new Refusal("scope_denied", "This terminal needs its live owner's approval.");

function binding(
  settings: Settings,
  thread: string,
  dir: string,
  selected: Selection,
  owner: TerminalOwner,
) {
  const scope = settings.client;
  if (!scope) throw refused();
  const lifetime = scope.signal();
  const stop = new AbortController();
  const signal = AbortSignal.any([lifetime, stop.signal]);
  const pin = identity(selected.terminal);
  const conversation = selected.conversation;
  const instance_id = Bun.randomUUIDv7();
  let active: Promise<TurnOutcome> | undefined;
  const current = async () => {
    if (signal.aborted) return undefined;
    const record = await readRecord(dir).catch(() => undefined);
    const observed = await Promise.resolve()
      .then(() => owner.inspect())
      .catch(() => undefined);
    if (
      record?.thread !== thread ||
      record.closed_at !== undefined ||
      record.closing_at !== undefined ||
      !isBorrowed(record) ||
      record.harness !== selected.harness ||
      signal.aborted ||
      !observed ||
      observed.core_id !== selected.core_id ||
      observed.harness !== selected.harness ||
      observed.conversation !== conversation ||
      identity(observed.terminal) !== pin ||
      observed.terminal.state !== "live" ||
      observed.terminal.labels["fap.thread"] ||
      observed.terminal.labels["fap.instance"]
    ) {
      stop.abort();
      return undefined;
    }
    return observed.terminal;
  };
  const allowed = (caller: Settings) => !signal.aborted && caller.client === scope;
  const reference = async (caller: Settings) => {
    if (!allowed(caller)) return undefined;
    const target = await current();
    return target && allowed(caller)
      ? ({
          provider: "herdr-core",
          ownership: "borrowed",
          terminal_id: target.address,
          instance_id,
        } as const)
      : undefined;
  };
  const run = async (turn: TurnInput, interrupt: AbortSignal): Promise<TurnOutcome> => {
    const cancel = AbortSignal.any([signal, interrupt]);
    const interrupted: TurnOutcome = { status: "interrupted", response: "", undispatched: true };
    if (cancel.aborted) return interrupted;
    const ceilings = await readCeilings(settings);
    if (!accessCovers(ceilings.access, "operate") || ceilings.preset_ceiling !== "full-access")
      throw refused();
    const target = await current();
    if (!target) throw refused();
    if (!available(target)) {
      stop.abort();
      throw new Error("Check the busy or blocked terminal. No message sent.");
    }
    if (cancel.aborted) return interrupted;
    try {
      const response = await owner.dispatch({
        terminal: target,
        conversation,
        thread,
        turn_id: turn.turn_id,
        message: turn.message,
        signal: cancel,
      });
      if (cancel.aborted) return { status: "interrupted", response: "" };
      if (typeof response !== "string" || !(await current())) throw refused();
      if (cancel.aborted) return { status: "interrupted", response: "" };
      return { status: "success", response };
    } catch {
      // No callback error or unrelated screen content enters the transcript.
      // A write could have succeeded. Never advance to another queued input.
      stop.abort();
      if (interrupt.aborted) return { status: "interrupted", response: "" };
      return {
        status: "error",
        response: "",
        error: "Delivery unknown. Inspect the terminal before sending again.",
      };
    }
  };
  const deliver: Conversation["run"] = async (turn, io) => {
    if (active) throw refused();
    active = run(turn, io.interrupted);
    try {
      const result = await active;
      if (result.status === "success") io.emit({ type: "text", text: result.response });
      return result;
    } finally {
      active = undefined;
    }
  };
  async function release() {
    stop.abort();
    await active?.catch(() => undefined);
  }
  async function observer(core: string, instance: string, terminal: Terminal) {
    if (
      instance_id !== instance ||
      core !== selected.core_id ||
      identity(terminal) !== pin ||
      !(await current())
    )
      return undefined;
    return signal;
  }
  async function ready() {
    const live = await current();
    return live !== undefined && available(live);
  }
  return { dir, allowed, signal, reference, deliver, release, observer, ready };
}

export function bind(
  settings: Settings,
  thread: string,
  dir: string,
  selected: Selection,
  owner: TerminalOwner,
) {
  const handle = binding(settings, thread, dir, selected, owner);
  if (handle.signal.aborted || bindings.has(thread)) throw refused();
  bindings.set(thread, handle);
  handle.signal.addEventListener(
    "abort",
    () => {
      if (bindings.get(thread) === handle) bindings.delete(thread);
    },
    { once: true },
  );
  return handle;
}

export function requireOwner(settings: Settings, thread: string) {
  if (!bindings.get(thread)?.allowed(settings)) throw refused();
}

export async function borrowedRef(
  settings: Settings,
  thread: string,
): Promise<ThreadView["terminal_ref"]> {
  return bindings.get(thread)?.reference(settings);
}

export const borrowedObserver = async (
  thread: string,
  core: string,
  instance: string,
  terminal: Terminal,
) => bindings.get(thread)?.observer(core, instance, terminal);

export function borrowedSurface(base: Surface): Surface {
  return {
    id: BORROWED,
    label: "Borrowed terminal",
    capabilities: base.capabilities,
    locate: base.locate,
    open: ({ thread, thread_dir }) => ({
      run: (input, io) => {
        const grant = bindings.get(thread);
        if (!grant || grant.dir !== thread_dir) throw refused();
        return grant.deliver(input, io);
      },
      close: async () => {},
    }),
    close_thread: async ({ thread, thread_dir }) => {
      const grant = bindings.get(thread);
      if (grant && grant.dir === thread_dir) await grant.release();
    },
  };
}
