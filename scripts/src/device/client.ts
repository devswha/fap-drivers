import { createThread, type Created } from "../core/create.ts";
import { createParams, type CreateParams } from "../core/create-params.ts";
import type { Settings, ToolsSettings } from "../core/env.ts";
import { followEvents, type EventsParams } from "../core/follow.ts";
import { admitAsync } from "../core/handed.ts";
import {
  listThreads,
  renameThread,
  setModel,
  setReasoning,
  type ListParams,
  type Models,
  type ModelsParams,
  type RenameParams,
  type SetModelParams,
  type SetReasoningParams,
  type Updated as LocalUpdated,
} from "../core/manage.ts";
import type { ThreadEvent } from "../core/progress.ts";
import { readThread, type ReadParams, type ReadResult } from "../core/reading.ts";
import { settle, type Result } from "../core/result.ts";
import { sendMessage, type SendParams, type Sent } from "../core/send.ts";
import {
  closeThread,
  interruptThread,
  type Closed,
  type CloseParams,
  type Interrupted,
  type InterruptParams,
} from "../core/stop.ts";
import { checkDevice } from "../core/target.ts";
import { routesFor } from "./addressed.ts";
import {
  closeParams,
  eventsParams,
  fleetLocalParams,
  interruptParams,
  listParams,
  modelsParams,
  readParams,
  renameParams,
  sendParams,
  setModelParams,
  setReasoningParams,
} from "../core/wire.ts";
import {
  decodeAs,
  decodeSent,
  type DeviceClosed,
  type DeviceInterrupted,
  type DeviceRead,
  type DeviceSent,
  type DeviceUpdated,
} from "./decode.ts";
import { fleetLocal, fleetOn, type FleetLocal, type FleetLocalParams } from "./fleet.ts";
import {
  harnessesParams,
  listHarnesses,
  type Harnesses,
  type HarnessesParams,
} from "./harnesses.ts";
import { installSkill, type Installed, type InstallParams } from "./install.ts";
import { listModelsOn } from "./models.ts";
import { LOCAL } from "./reach.ts";
import { closeOnDevice, forward, routeOn, type Route } from "./route.ts";
import { deviceEvents } from "./streams.ts";
import { listOnDevice, type DeviceThread, type Listing } from "./threads.ts";
import { closeWithTools, interruptWithTools, readWithTools, sendWithTools } from "./tools-calls.ts";
import type {
  ToolsClosed,
  ToolsCreated,
  ToolsInterrupted,
  ToolsRead,
  ToolsReceipt,
  ToolsUpdated,
} from "./tools-port.ts";
import { sentPolicy, updatePolicy } from "./key-policy.ts";
import { refuseEvents, toolsRouteOf, unlessLost } from "./tools-route.ts";
import { renameWithTools, setModelWithTools, setReasoningWithTools } from "./tools-updates.ts";

/**
 * The calls of one machine. `Answer` is what a create answers: a thread kept here (every harness
 * on this machine, and a `relay` harness on any), or a thread on that machine.
 */
/** `V` on a client connected with the caller's thread tools, nothing on any other. */
type Also<Tooled extends boolean, V> = Tooled extends true ? V : never;

export type DeviceCalls<Answer, Tooled extends boolean = false> = {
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

/**
 * The calls scoped to the machine `name`. Every call returns `{ kind: "ok", ... }` or
 * `{ kind: "error", error }` and parses its parameters with the parser the CLI uses. On this
 * machine a thread is local first and a device thread it created second; on another machine a
 * thread is that machine's, and `<device>/<thread>` names its machine from either.
 */
export function deviceCalls(
  settings: ToolsSettings,
  name: typeof LOCAL,
): DeviceCalls<Created | ToolsCreated, true>;
export function deviceCalls(settings: ToolsSettings, name: string): DeviceCalls<Made, true>;
export function deviceCalls(settings: Settings, name: typeof LOCAL): DeviceCalls<Created>;
export function deviceCalls(settings: Settings, name: string): DeviceCalls<Created | DeviceThread>;
export function deviceCalls(settings: Settings, name: string): DeviceCalls<Made, boolean> {
  const here = name === LOCAL;
  const call = <T extends object>(params: unknown, run: () => Promise<T>) =>
    settle(() => (params === undefined ? run() : admitAsync(settings, [name, params], run)));
  const routed = routesFor(settings, name);
  const updated = (op: string) => (route: Route, params: object) =>
    forward(settings, route, op, params, (answer) => decodeAs("updated", route.device, answer));
  return {
    harnesses: (params = {}) =>
      call(params, () => listHarnesses(settings, name, harnessesParams(params))),
    models: (params) => call(params, () => listModelsOn(settings, name, modelsParams(params))),
    thread_create: (params) =>
      call(params, async () => {
        // A relay harness takes the device as the relay names it; only a create that goes
        // through the reach needs a name safe for a shell line, and it checks that itself.
        return createThread(settings, createParams(params), here ? undefined : name);
      }),
    thread_list: (params = {}) =>
      settle(async (): Promise<Listing> => {
        const parsed = listParams(params);
        return here
          ? listThreads(settings, parsed)
          : listOnDevice(settings, checkDevice(name), parsed);
      }),
    thread_read: (params) =>
      routed(
        () => readParams(params),
        (parsed) => readThread(settings, parsed),
        (route, parsed) =>
          forward(settings, route, "thread_read", parsed, (answer) =>
            decodeAs("read", route.device, answer),
          ),
        (route, parsed) => readWithTools(settings, route, parsed),
      ),
    thread_send: (params) =>
      routed(
        () => sendParams(params),
        (parsed) => sendMessage(settings, parsed),
        (route, parsed) =>
          forward(settings, route, "thread_send", parsed, (answer) =>
            decodeSent(route.device, answer),
          ),
        (route, parsed) => unlessLost("send", () => sendWithTools(settings, route, parsed)),
        sentPolicy,
        params,
      ),
    thread_interrupt: (params) =>
      routed(
        () => interruptParams(params),
        (parsed) => interruptThread(settings, parsed),
        (route, parsed) =>
          forward(settings, route, "thread_interrupt", parsed, (answer) =>
            decodeAs("interrupted", route.device, answer),
          ),
        (route, parsed) =>
          unlessLost("interrupt", () => interruptWithTools(settings, route, parsed)),
        undefined,
        params,
      ),
    thread_close: (params) =>
      routed(
        () => closeParams(params),
        (parsed) => closeThread(settings, parsed),
        (route, parsed) => closeOnDevice(settings, route, parsed),
        (route, parsed) => unlessLost("close", () => closeWithTools(settings, route, parsed)),
        undefined,
        params,
      ),
    thread_rename: (params) =>
      routed(
        () => renameParams(params),
        (parsed) => renameThread(settings, parsed),
        updated("thread_rename"),
        (route, parsed) => unlessLost("rename", () => renameWithTools(settings, route, parsed)),
        updatePolicy("thread_rename"),
        params,
      ),
    thread_set_model: (params) =>
      routed(
        () => setModelParams(params),
        (parsed) => setModel(settings, parsed),
        updated("thread_set_model"),
        (route, parsed) =>
          unlessLost("set_model", () => setModelWithTools(settings, route, parsed)),
        updatePolicy("thread_set_model"),
        params,
      ),
    thread_set_reasoning: (params) =>
      routed(
        () => setReasoningParams(params),
        (parsed) => setReasoning(settings, parsed),
        updated("thread_set_reasoning"),
        (route, parsed) =>
          unlessLost("set_reasoning", () => setReasoningWithTools(settings, route, parsed)),
        undefined,
        params,
      ),
    events: async function* (params) {
      const parsed = eventsParams(params);
      const owned = await toolsRouteOf(settings, parsed.thread, parsed.all_scope);
      if (owned !== undefined) refuseEvents(owned);
      if (here) {
        yield* followEvents(settings, parsed);
        return;
      }
      const route = await routeOn(settings, name, parsed.thread, parsed.all_scope);
      if (route === undefined) yield* followEvents(settings, parsed);
      else yield* deviceEvents(settings, route, parsed);
    },
    install: (params = {}) => settle(() => installSkill(settings, name, params)),
    fleet_local: (params = {}) =>
      settle(async () => {
        const parsed = fleetLocalParams(params);
        return here ? fleetLocal(settings, parsed) : fleetOn(settings, name, parsed);
      }),
  };
}
