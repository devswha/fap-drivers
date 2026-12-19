import { asText, isRecord, type Json } from "../../core/disk/files.ts";
import {
  SUBAGENT_STATES,
  type SubagentBody,
  type SubagentState,
} from "../../core/events/subagent.ts";
import { fapObject, toAcp } from "./names.ts";

// ACP's `subagent_update` and FAP's `subagent` row, both ways. ACP sends the child's state as a
// snapshot object and its controls as per-child capability objects: the row names the state and
// keeps the snapshot and the capabilities whole, so an editor is told exactly what the agent sent.
// `cancel` is offered only while it is an object (ACP: "an object, including {}, means
// supported"). The parent link (`parent_turn_id`, `tool_call_id`) and `native_id` are the host's:
// the core fills them on the way in, and they never go out on the wire (fap#11).

// A `null` state clears the report and leaves the child's activity unconfirmed.
const stateOf = (value: unknown): SubagentState | undefined => {
  if (value === undefined) return undefined;
  const named = isRecord(value) ? asText(value["state"]) : undefined;
  return SUBAGENT_STATES.find((state) => state === named) ?? "unknown";
};

// `null` capabilities clear every control the child offered.
const capabilitiesOf = (value: unknown): SubagentBody["capabilities"] | undefined => {
  if (value === undefined) return undefined;
  if (!isRecord(value)) return {};
  const { cancel, _meta } = fapObject(value);
  return {
    ...(isRecord(cancel) ? { cancel } : {}),
    ...(isRecord(_meta) ? { _meta } : {}),
  };
};

const texts = (value: unknown): readonly string[] | undefined =>
  Array.isArray(value) ? value.filter((item) => typeof item === "string") : undefined;

const acp = (value: Json): Json => {
  const converted = toAcp(value);
  return isRecord(converted) ? converted : {};
};

/** The `subagent` row one `subagent_update` folds to, named by the child's ACP session id. */
export const foldSubagent = (update: Json): SubagentBody => {
  const session = asText(update["sessionId"]) ?? "";
  const snapshot = update["state"];
  const state = stateOf(snapshot);
  const capabilities = capabilitiesOf(update["capabilities"]);
  const title = asText(update["title"]);
  const description = asText(update["description"]);
  const cwd = asText(update["cwd"]);
  const additional_directories = texts(update["additionalDirectories"]);
  return {
    kind: "subagent",
    thread: session,
    native_id: session,
    ...(title === undefined ? {} : { title }),
    ...(description === undefined ? {} : { description }),
    ...(cwd === undefined ? {} : { cwd }),
    ...(additional_directories === undefined ? {} : { additional_directories }),
    ...(state === undefined ? {} : { state }),
    ...(isRecord(snapshot) ? { state_snapshot: fapObject(snapshot) } : {}),
    ...(capabilities === undefined ? {} : { capabilities }),
  };
};

/** The `subagent_update` fields a row unfolds to, the child named by its thread id. */
export const unfoldSubagent = (event: SubagentBody): Json => ({
  sessionId: event.thread,
  ...(event.title === undefined ? {} : { title: event.title }),
  ...(event.description === undefined ? {} : { description: event.description }),
  ...(event.capabilities === undefined ? {} : { capabilities: acp(event.capabilities) }),
  ...(event.state_snapshot !== undefined
    ? { state: acp(event.state_snapshot) }
    : event.state === undefined
      ? {}
      : { state: { state: event.state } }),
  ...(event.cwd === undefined ? {} : { cwd: event.cwd }),
  ...(event.additional_directories === undefined
    ? {}
    : { additionalDirectories: event.additional_directories }),
});
