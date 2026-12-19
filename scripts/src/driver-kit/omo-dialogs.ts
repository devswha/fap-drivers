import { asText } from "../core/disk/files.ts";
import { approvalNotice, decide } from "./approvals.ts";
import type { Preset } from "./capabilities.ts";
import { isResponse } from "./omo-rpc-frames.ts";
import type { Answered, Frame } from "./specs.ts";

// The dialogs omo raises on the RPC wire (`extension_ui_request`) and how a runner, which has no
// human to ask, answers them. A dialog blocks the engine until a client answers it; status and
// widget requests do not.
const DIALOGS: ReadonlySet<string> = new Set(["select", "confirm", "input", "editor", "question"]);

const ALLOW = "Allow once";
const TITLE = /^Permission required: \S+$/;

const texts = (value: unknown): string[] =>
  Array.isArray(value) ? value.flatMap((item) => (typeof item === "string" ? [item] : [])) : [];

// omo's permission system builds its prompt one way: a select titled `Permission required:
// <permission>`, a blank line and the request, the options Allow once, Allow always, an optional
// wider allow, Deny and Deny with feedback, and the id of the tool call it approves. An ordinary
// select that only looks like it is no approval.
const isPermissionPrompt = (frame: Frame): boolean => {
  const [title, blank, request] = (asText(frame["title"]) ?? "").split("\n");
  const options = texts(frame["options"]);
  const [first, second] = options;
  return (
    frame["method"] === "select" &&
    TITLE.test(title ?? "") &&
    blank === "" &&
    (request ?? "").trim() !== "" &&
    asText(frame["toolCallId"]) !== undefined &&
    Array.isArray(frame["options"]) &&
    options.length === frame["options"].length &&
    (options.length === 4 || options.length === 5) &&
    first === ALLOW &&
    second === "Allow always" &&
    options.at(-2) === "Deny" &&
    options.at(-1) === "Deny with feedback"
  );
};

// The approval table answers: a permission prompt is a `permission` request, which only
// full-access allows (omo raises it then only for the caller's own `ask` rules; under any other
// preset omo asks only about what that preset does not allow, so it is declined, the way omo's
// print mode refuses it). Every other dialog is a `question` for a human, and is cancelled. A
// dialog with a positive timeout is settled by omo when it runs out; one without (omo starts no
// timer for 0 either) waits until omo reads the answer, which omo acknowledges under its id.
export const answerDialog = (frame: Frame, preset: Preset): Answered | undefined => {
  if (frame["type"] !== "extension_ui_request" || !DIALOGS.has(asText(frame["method"]) ?? ""))
    return undefined;
  const id = asText(frame["id"]);
  if (id === undefined) return undefined;
  const title = (asText(frame["title"]) ?? asText(frame["method"]) ?? "").split("\n")[0] ?? "";
  const kind = isPermissionPrompt(frame) ? "permission" : "question";
  const decision = decide(preset, kind);
  // One notice format for every harness: the table's decision, then what omo asked.
  const notice = `${approvalNotice(preset, kind, decision)}: ${title}`;
  const receipt =
    typeof frame["timeout"] === "number" && frame["timeout"] > 0
      ? {}
      : { receipt: (reply: Frame) => isResponse(reply, "extension_ui_response", id) };
  return decision === "allow"
    ? { reply: { type: "extension_ui_response", id, value: ALLOW }, notice, ...receipt }
    : { reply: { type: "extension_ui_response", id, cancelled: true }, notice, ...receipt };
};
