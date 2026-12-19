import type { Result } from "./core/primitives/result.ts";

// The shape omo's relay helpers take threads through (`list`, `read`, `send`), answered from this
// SDK's calls. Typed structurally here so the omo runtime is never imported.
type PortError = { readonly code: string; readonly message: string; readonly next_action: string };
type PortAnswer<Value> =
  | ({ readonly kind: "ok" } & Value)
  | { readonly kind: "error"; readonly error: PortError };
type PortState = "running" | "idle" | "inactive" | "archived";

export type PortRow = { readonly thread: string; readonly name: string; readonly machine?: string };

type Listable = { readonly thread: string; readonly name: string; readonly device?: string };

/** The three calls the port answers from; `connect()` returns them. */
export type PortCalls = {
  readonly thread_list: (params: {
    readonly all_scope?: boolean;
    readonly state?: readonly ("running" | "idle" | "archived")[];
  }) => Promise<Result<{ readonly threads: readonly Listable[] }>>;
  readonly thread_read: (params: {
    readonly thread: string;
    readonly wait_ms?: number;
    readonly max_bytes?: number;
    readonly all_scope?: boolean;
  }) => Promise<Result<{ readonly items: readonly unknown[] }>>;
  readonly thread_send: (params: {
    readonly thread: string;
    readonly message: string;
    readonly delivery?: "auto" | "steer" | "follow_up";
    readonly all_scope?: boolean;
  }) => Promise<Result<object>>;
};

const answer = async <T extends object, Value extends object>(
  pending: Promise<Result<T>>,
  value: (ok: T) => Value,
): Promise<PortAnswer<Value>> => {
  const result = await pending;
  if (result.kind === "ok") return { kind: "ok", ...value(result) };
  const { code, message, next_action } = result.error;
  return { kind: "error", error: { code, message, next_action: next_action ?? "" } };
};

// A harness thread has no live session to be idle in, so the thread tools' `inactive` and
// `idle` are the same state here.
const stateOf = (state: PortState): "running" | "idle" | "archived" =>
  state === "inactive" ? "idle" : state;

const rowOf = ({ thread, name, device }: Listable): PortRow => ({
  thread,
  name,
  ...(device === undefined ? {} : { machine: device }),
});

/**
 * Harness threads behind the thread port the omo relay helpers take (`sendToThreads`,
 * `readThreads`): rows are `{ thread, name, machine? }`, a device thread's `machine` its device.
 */
export const threadPort = (calls: PortCalls) => ({
  list: (options: { readonly all_scope?: boolean; readonly state?: readonly PortState[] } = {}) => {
    const state =
      options.state === undefined ? undefined : [...new Set(options.state.map(stateOf))];
    return answer(
      calls.thread_list({
        ...(options.all_scope === undefined ? {} : { all_scope: options.all_scope }),
        ...(state === undefined ? {} : { state }),
      }),
      (listed) => ({ threads: listed.threads.map(rowOf) }),
    );
  },
  read: (
    thread: string,
    options: {
      readonly wait_ms?: number;
      readonly max_bytes?: number;
      readonly all_scope?: boolean;
    } = {},
  ) => answer(calls.thread_read({ ...options, thread }), (read) => ({ thread, items: read.items })),
  send: (
    thread: string,
    message: string,
    options: {
      readonly delivery?: "auto" | "steer" | "follow_up";
      readonly all_scope?: boolean;
    } = {},
  ) => answer(calls.thread_send({ ...options, thread, message }), () => ({ thread })),
});
