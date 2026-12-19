import { type Created } from "../core/create.ts";
import { type CreateParams } from "../core/create-params.ts";
import type { Json } from "../core/files.ts";
import { type EventsParams } from "../core/follow.ts";
import {
  type ListParams,
  type Models,
  type ModelsParams,
  type RenameParams,
  type SetModelParams,
  type SetReasoningParams,
  type Updated as LocalUpdated,
} from "../core/manage.ts";
import type { ThreadEvent } from "../core/progress.ts";
import { type ReadParams, type ReadResult } from "../core/reading.ts";
import { type Result } from "../core/result.ts";
import { type SendParams, type Sent } from "../core/send.ts";
import {
  type Closed,
  type CloseParams,
  type Interrupted,
  type InterruptParams,
} from "../core/stop.ts";
import {
  type DeviceClosed,
  type DeviceInterrupted,
  type DeviceRead,
  type DeviceSent,
  type DeviceUpdated,
} from "./decode.ts";
import { type FleetLocal, type FleetLocalParams } from "./fleet.ts";
import { type Harnesses, type HarnessesParams } from "./harnesses.ts";
import { type Installed, type InstallParams } from "./install.ts";
import { type DeviceThread, type Listing } from "./threads.ts";
import type {
  ToolsClosed,
  ToolsCreated,
  ToolsInterrupted,
  ToolsRead,
  ToolsReceipt,
  ToolsUpdated,
} from "./tools-port.ts";

/**
 * The calls of one machine. `Answer` is what a create answers: a thread kept here (every harness
 * on this machine, and a `relay` harness on any), or a thread on that machine.
 */
/** `V` on a client connected with the caller's thread tools, nothing on any other. */
type Also<Tooled extends boolean, V> = Tooled extends true ? V : never;

export type DeviceCalls<Answer, Tooled extends boolean = false> = {
  readonly call: (op: string, json: Json) => Promise<Result<object>>;
  /** Every harness as that machine has it: binary, version, route and whether it is there. */
  readonly harnesses: (params?: HarnessesParams) => Promise<Result<Harnesses>>;
  readonly models: (params: ModelsParams) => Promise<Result<Models>>;
  readonly thread_create: (params: CreateParams) => Promise<Result<Answer>>;
  /** The threads on that machine, and only those: a thread it points to lives on another one. */
  readonly thread_list: (params?: ListParams) => Promise<Result<Listing>>;
  readonly thread_read: (
    params: ReadParams,
  ) => Promise<Result<ReadResult | DeviceRead | Also<Tooled, ToolsRead>>>;
  readonly thread_send: (
    params: SendParams,
  ) => Promise<Result<Sent | DeviceSent | Also<Tooled, ToolsReceipt>>>;
  readonly thread_interrupt: (
    params: InterruptParams,
  ) => Promise<Result<Interrupted | DeviceInterrupted | Also<Tooled, ToolsInterrupted>>>;
  readonly thread_close: (
    params: CloseParams,
  ) => Promise<Result<Closed | DeviceClosed | Also<Tooled, ToolsClosed>>>;
  readonly thread_rename: (params: RenameParams) => Promise<Result<Updated<Tooled>>>;
  readonly thread_set_model: (params: SetModelParams) => Promise<Result<Updated<Tooled>>>;
  readonly thread_set_reasoning: (params: SetReasoningParams) => Promise<Result<Updated<Tooled>>>;
  /** A thread's events as they happen. Throws the refusal when the thread cannot be found. */
  readonly events: (params: EventsParams) => AsyncGenerator<ThreadEvent>;
  /** Clones or updates this skill on that machine and links it into `~/.agents/skills`. */
  readonly install: (params?: InstallParams) => Promise<Result<Installed>>;
  /** That machine's own threads as fleet rows, every workspace, with its skill revision. */
  readonly fleet_local: (params?: FleetLocalParams) => Promise<Result<FleetLocal>>;
};

type Updated<Tooled extends boolean> = LocalUpdated | DeviceUpdated | Also<Tooled, ToolsUpdated>;

/** What a create answers on any machine: an omo thread of the thread tools is the third kind. */
export type Made = Created | DeviceThread | ToolsCreated;

export type DeviceClient<
  Kind = Created | DeviceThread,
  Tooled extends boolean = false,
> = DeviceCalls<Kind, Tooled> & {
  /** The machine these calls run on; `local` is this one. */
  readonly name: string;
};
