import { clientOf, type Harness, type ToolsHarness } from "./src/connect.ts";
import { resolveSettings, type ConnectOptions } from "./src/core/env.ts";
import type { ThreadTools } from "./src/device/tools-port.ts";
import { answerCall } from "./src/link/answer.ts";
import { answerEvents, answerPoll, machineIdentity, streamSelector } from "./src/link/host.ts";
import { op_list as registered } from "./src/ops/index.ts";

export {
  brief,
  parseReport,
  REPORT_SCHEMA,
  type Brief,
  type Report,
} from "./src/handover/build.ts";
export type { Parent } from "./src/handover/build.ts";
export type { Handover, Skipped } from "./src/handover/skills.ts";
export type { Memory } from "./src/handover/memory.ts";
export {
  LEVELS,
  PRESETS,
  type Capabilities,
  type Level,
  type Preset,
} from "./src/driver/capabilities.ts";
export type { Model } from "./src/driver/contract.ts";
export type { Created } from "./src/core/create.ts";
export type { CreateParams } from "./src/core/create-params.ts";
export type { ConnectOptions } from "./src/core/env.ts";
export type { EventsParams, Poll, WatchLine } from "./src/core/follow.ts";
export type { Delivered, Subscribe } from "./src/link/link.ts";
export type { Received } from "./src/link/answer.ts";
export type { Streamed } from "./src/link/host.ts";
export type { ThreadId, TurnId } from "./src/core/ids.ts";
export type {
  Listed,
  ListParams,
  Models,
  ModelsParams,
  RenameParams,
  SetModelParams,
  SetReasoningParams,
  Updated,
} from "./src/core/manage.ts";
export { eventLine, type ThreadEvent } from "./src/core/progress.ts";
export type { ReadParams, ReadResult } from "./src/core/reading.ts";
export { Refusal } from "./src/core/result.ts";
export type { ErrorCode, Failure, Ok, Result } from "./src/core/result.ts";
export type { PendingSteer, Receipt, SendParams, Sent } from "./src/core/send.ts";
export type { Closed, CloseParams, Interrupted, InterruptParams } from "./src/core/stop.ts";
export type { Item } from "./src/core/transcript.ts";
export type { TurnStatus, Usage } from "./src/core/turns.ts";
export type { ThreadStatus, ThreadView, TurnView } from "./src/core/views.ts";
export type { DeviceCalls, DeviceClient } from "./src/device/client.ts";
export type {
  DeviceClosed,
  DeviceCreated,
  DeviceInterrupted,
  DeviceRead,
  DeviceSent,
  DeviceThreadView,
  DeviceUpdated,
} from "./src/device/decode.ts";
export type { DeviceRow, DeviceThread, Listing } from "./src/device/threads.ts";
export type { HarnessRoute, HarnessRow, Harnesses } from "./src/device/harnesses.ts";
export type { Installed, InstallParams } from "./src/device/install.ts";
export type { PortCalls, PortRow } from "./src/port.ts";
export type { Made } from "./src/device/client.ts";
export type {
  ThreadTools,
  ToolAnswer,
  ToolCall,
  ToolsClosed,
  ToolsCreated,
  ToolsInterrupted,
  ToolsMonitor,
  ToolsRead,
  ToolsReceipt,
  ToolsThreadView,
  ToolsUpdated,
} from "./src/device/tools-port.ts";
export type { Device, Devices, RelayDevice } from "./src/device/roster.ts";
export type {
  Freshness,
  FleetExternal,
  FleetMachine,
  FleetNode,
  FleetSnapshot,
  FleetTurn,
} from "./src/core/fleet.ts";
export { deviceKey as device_key } from "./src/core/origin.ts";
export type { Creator, CreatorKind, Origin } from "./src/core/origin.ts";
export type { FleetLocal, FleetLocalParams, FleetParams } from "./src/device/fleet.ts";
export { applyEvent as apply_fleet_event } from "./src/core/fleet-stream.ts";
export type { FleetClock, FleetEvent, FleetStreamParams } from "./src/core/fleet-stream.ts";

export type { Harness, ToolsHarness } from "./src/connect.ts";

/**
 * A client over one state folder. The interface starts from a device: `device(name)` is the
 * client of one machine, `here` is this machine's, and the calls at the top level are `here`'s,
 * except that the top-level `thread_list` also lists the device threads this machine created.
 * Every call returns `{ kind: "ok", ... }` or
 * `{ kind: "error", error: { code, message, next_action?, details? } }`, the shape of omo's
 * thread tools, and never throws for a refusal the caller can act on. Passing the eval cell's
 * `tool` object as `tools` sends every `omo` thread through the caller's thread tools.
 */
export function connect(options: ConnectOptions & { readonly tools: ThreadTools }): ToolsHarness;
export function connect(options?: ConnectOptions): Harness;
export function connect(options: ConnectOptions = {}): Harness | ToolsHarness {
  return clientOf(resolveSettings(options));
}

export const harness: Harness = connect();

/**
 * Every op this SDK answers, as a face lists it: its name and description, its access level, how
 * a failed call may be sent again (`retry`), and whether only another machine calls it
 * (`internal`).
 */
export const op_list = () =>
  registered().map(({ name, description, access, retry, internal }) => ({
    name,
    description,
    access,
    retry,
    internal,
  }));

/**
 * What this machine answers another machine with: a call it was sent (`cli.ts call`, `forward`,
 * `call-forwarded`), a thread's events and short reads of them (`events --cursor`, `poll`,
 * `stream`), and the facts its health check reports.
 */
export const host = {
  answer_call: answerCall,
  events: answerEvents,
  poll: answerPoll,
  selector: streamSelector,
  identity: machineIdentity,
} as const;
