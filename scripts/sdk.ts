import {
  clientOf,
  type Harness as Client,
  type ToolsHarness as ToolsClient,
} from "./src/connect.ts";
import { resolveSettings, type ConnectOptions } from "./src/core/env.ts";
import type { Params } from "./src/device/client.ts";
import type { ThreadTools } from "./src/device/tools-port.ts";
import { answerCall } from "./src/link/answer.ts";
import { answerEvents, answerPoll, machineIdentity, streamSelector } from "./src/link/host.ts";
import { clientScope, closeClient } from "./src/link/scope.ts";
import { serveStdio } from "./src/link/serve.ts";
import { op_list as registered } from "./src/ops/index.ts";
import { openConnection } from "./src/wire/acp/connection.ts";
import {
  ACP_ERRORS,
  AcpError,
  errorReply,
  readFrames,
  RpcRefusal,
} from "./src/wire/acp/jsonrpc.ts";
import {
  blockToAcp,
  DISCRIMINATORS,
  OPEN_FIELDS,
  blockToFap,
  toAcp,
  toFap,
} from "./src/wire/acp/names.ts";
import {
  escapedText,
  isShowable,
  REQUEST_TEXT_MAX,
  requestText,
  strippedText,
} from "./src/wire/acp/request-text.ts";
import { tryRequestDigest } from "./src/core/request-digest.ts";
import {
  DEPTH_MAX,
  ID_MAX,
  META_MAX,
  REQUEST_MAX,
  RUN_MAX,
  URL_MAX,
  httpUrl,
} from "./src/core/shown.ts";
import { newUnfolding, unfoldEvent } from "./src/wire/acp/unfold.ts";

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
/** thread_create's input as its schema types it; a create without `harness` is refused with the ids. */
export type CreateParams = Params<"thread_create">;
export type { ConnectOptions } from "./src/core/env.ts";
export type { EventsParams, Poll, WatchLine } from "./src/core/follow.ts";
export type { Delivered, Subscribe } from "./src/link/link.ts";
export type { Pipe, PipeProvider } from "./src/link/pipe.ts";
export type { Received } from "./src/link/answer.ts";
export type { Streamed } from "./src/link/host.ts";
export { isThreadId, type ThreadId, type TurnId } from "./src/core/ids.ts";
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
export type { ContentBlock } from "./src/core/content.ts";
export {
  VOCABULARIES,
  type Vocabulary,
  type VocabularyBody,
  type VocabularyEvent,
} from "./src/core/vocabulary.ts";
export type { ReadParams, ReadResult } from "./src/ops/read-view.ts";
export { Refusal } from "./src/core/result.ts";
export type { ErrorCode, Failure, Ok, Result } from "./src/core/result.ts";
export type { PendingSteer, Receipt, SendParams, Sent } from "./src/core/send.ts";
export type { Closed, CloseParams, Interrupted, InterruptParams } from "./src/core/stop.ts";
export type { Item } from "./src/core/transcript.ts";
export type { TurnStatus, Usage } from "./src/core/turns.ts";
export type { ThreadStatus, ThreadView, TurnView } from "./src/core/views.ts";
export type { DeviceCalls, DeviceClient, Params } from "./src/device/client.ts";
export type {
  DeviceClosed,
  DeviceCreated,
  DeviceInterrupted,
  DeviceRead,
  DeviceSent,
  DeviceThreadView,
  DeviceUpdated,
} from "./src/device/decode.ts";
export type { DeviceThread } from "./src/device/create-on-device.ts";
export type { DeviceRow, Listing } from "./src/device/threads.ts";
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
export { deviceKey as device_key, sameNode as same_node } from "./src/core/origin.ts";
export type { Creator, CreatorKind, Origin } from "./src/core/origin.ts";
export type { FleetLocal, FleetLocalParams, FleetParams } from "./src/device/fleet.ts";
export { applyEvent as apply_fleet_event } from "./src/core/fleet-stream.ts";
export { releaseWatches as release_watches } from "./src/core/watchers.ts";
export type { FleetClock, FleetEvent, FleetStreamParams } from "./src/core/fleet-stream.ts";
/** How the faces read an answer they hold as unknown JSON, and a flag of their command line. */
export { asText, isRecord, type Json } from "./src/core/files.ts";
export type { AcpVersion } from "./src/wire/acp/capabilities.ts";
export type {
  Connection as AcpConnection,
  Served as AcpServed,
} from "./src/wire/acp/connection.ts";
export type { Unfolding as AcpUnfolding } from "./src/wire/acp/unfold.ts";

/**
 * The Agent Client Protocol as the ACP agent face speaks it: JSON-RPC frames read from a byte
 * stream, a two-way peer that serves and asks, the error codes ACP names, the field names on
 * each side (camelCase there, snake_case here), and a thread's events as `session/update`.
 */
export const acp = {
  ERRORS: ACP_ERRORS,
  AcpError,
  RpcRefusal,
  errorReply,
  readFrames,
  openConnection,
  toAcp,
  toFap,
  blockToAcp,
  blockToFap,
  DISCRIMINATORS,
  OPEN_FIELDS,
  newUnfolding,
  unfoldEvent,
  requestText,
  REQUEST_TEXT_MAX,
  escapedText,
  strippedText,
  isShowable,
  tryRequestDigest,
  META_MAX,
  ID_MAX,
  URL_MAX,
  RUN_MAX,
  DEPTH_MAX,
  REQUEST_MAX,
  httpUrl,
} as const;
export { option } from "./src/core/args.ts";

/**
 * `close()` stops this client's calls under way and its subscriptions, on every route, and lets
 * its caller's route choices go (references/link.md section 3): a pipe another client of the
 * caller still rides goes on, and the next call chooses its route again.
 */
type Closing = { readonly close: () => Promise<void> };
export type Harness = Client & Closing;
export type ToolsHarness = ToolsClient & Closing;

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
  const client = clientOf({ ...resolveSettings(options), client: clientScope() });
  return { ...client, close: () => closeClient(client.settings) };
}

export const harness: Harness = connect();

/**
 * Every op this SDK answers, as a face lists it: its name and description, its input as a JSON
 * Schema (`input`), its access level, how a failed call may be sent again (`retry`), and whether
 * only another machine calls it (`internal`).
 */
export const op_list = () =>
  registered().map(({ name, description, input, access, retry, internal }) => ({
    name,
    description,
    input: input.json,
    access,
    retry,
    internal,
  }));

/**
 * What this machine answers another machine with: a call it was sent (`cli.ts call`, `forward`,
 * `call-forwarded`), a thread's events and short reads of them (`events --cursor`, `poll`,
 * `stream`), the facts its health check reports, and the pipe route over this process's stdin
 * and stdout (`link serve`), which ends when the pipe does.
 */
export const host = {
  answer_call: answerCall,
  events: answerEvents,
  poll: answerPoll,
  selector: streamSelector,
  identity: machineIdentity,
  serve_link: serveStdio,
} as const;
