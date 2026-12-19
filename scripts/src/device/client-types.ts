import type { Infer } from "../../vendor/surface/index.ts";
import type { Created } from "../core/create/create.ts";
import type { Json } from "../core/disk/files.ts";
import type { ThreadEvent } from "../core/events/progress.ts";
import type { Result } from "../core/primitives/result.ts";
import type { inputs } from "../ops/fields.ts";
import type { ops } from "../ops/index.ts";
import type { Parsed } from "../ops/parse.ts";
import type { DeviceThread } from "./create-on-device.ts";
import type { ToolsCreated } from "./tools-port.ts";

// A client's calls are the registry's (src/ops): one method per call, given the type of the call's
// input schema and answering what the registry types, so a call or a field added there is the
// SDK's without a line here.

type Registry = typeof ops;

/**
 * What the call (or the event stream) `K` is given: the type of its input schema in `ops/fields.ts`,
 * each optional field given or left out, as the parser hands it on.
 */
export type Params<K extends keyof typeof inputs> = Parsed<Infer<(typeof inputs)[K]>>;

/** The calls connect() answers at its top for every machine at once; no machine's client has them. */
export const FLEET_WIDE = ["fleet", "devices"] as const;

/**
 * The calls of one machine's client: every registered call but the fleet-wide ones and the
 * internal ones, which only another machine makes (`call` still reaches them by name). A call is
 * a method only where its op is typed `internal: false`.
 */
export type MachineOp = Exclude<
  { [K in keyof Registry]: Registry[K]["internal"] extends false ? K : never }[keyof Registry],
  (typeof FLEET_WIDE)[number]
>;

/**
 * What `K` answers on a client: a create, the client's `Answer`; any other call, what the registry
 * types, less what only the caller's thread tools answer (`transport: "tools"`) on a client that
 * was connected without them.
 */
type Answered<K extends MachineOp, Answer, Tooled extends boolean> = K extends "thread_create"
  ? Result<Answer>
  : Tooled extends true
    ? Awaited<ReturnType<Registry[K]["invoke"]>>
    : Exclude<Awaited<ReturnType<Registry[K]["invoke"]>>, { readonly transport: "tools" }>;

// As the vendored surface's `bind` types a call: one whose input requires no field may be given none.
type Method<K extends MachineOp, Answer, Tooled extends boolean> =
  Readonly<Record<string, never>> extends Params<K>
    ? (params?: Params<K>) => Promise<Answered<K, Answer, Tooled>>
    : (params: Params<K>) => Promise<Answered<K, Answer, Tooled>>;

export type MachineCalls<Answer, Tooled extends boolean> = {
  readonly [K in MachineOp]: Method<K, Answer, Tooled>;
};

/**
 * The calls of one machine. `Answer` is what a create answers: a thread kept here (every harness
 * on this machine, and a `relay` harness on any), or a thread on that machine. `Tooled` is true on
 * a client connected with the caller's thread tools.
 */
export type DeviceCalls<Answer, Tooled extends boolean = false> = MachineCalls<Answer, Tooled> & {
  /** Any registered call by its name, an internal one too: what `cli.ts call <op>` runs. */
  readonly call: (op: string, json: Json) => Promise<Result<object>>;
  /**
   * A thread's events as they happen, until `signal` fires: the stream then ends, a next() still
   * waiting included. Throws the refusal when the thread cannot be found.
   */
  readonly events: (
    params: Params<"events"> & { readonly signal?: AbortSignal },
  ) => AsyncGenerator<ThreadEvent>;
};

/** What a create answers on any machine: an omo thread of the thread tools is the third kind. */
export type Made = Created | DeviceThread | ToolsCreated;

export type DeviceClient<
  Kind = Created | DeviceThread,
  Tooled extends boolean = false,
> = DeviceCalls<Kind, Tooled> & {
  /** The machine these calls run on; `local` is this one. */
  readonly name: string;
};
