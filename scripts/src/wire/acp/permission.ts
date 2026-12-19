import { asText, isRecord, type Json } from "../../core/disk/files.ts";
import { requestPolicy, type Resolved } from "../../core/requests/requests.ts";
import { approvalNotice, decide, type ApprovalKind } from "../../driver-kit/approvals.ts";
import type { PeerIo } from "../../driver-kit/specs.ts";
import { fapObject } from "./names.ts";
import { requestMetaFits, requestText } from "./request-text.ts";

// session/request_permission as a request (core/requests/requests.ts): a caller answers it with one of its
// options, or a cancel, within the thread's window; else the preset answers through the approval
// table. The preset picks `allow_once`, never `allow_always`, so it grants nothing durable; a
// decline picks `reject_once`, then any reject option, then the `cancelled` outcome. When the
// preset answers, the notice it said before requests existed is still said, word for word.

export const PERMISSION = "session/request_permission";

const KINDS: Readonly<Record<string, ApprovalKind>> = {
  edit: "file_change",
  delete: "file_change",
  move: "file_change",
  execute: "command",
};

// v1 names the tool call (`toolCall`); v2 a `subject` that is a tool call or a command to run.
const subjectOf = (
  params: Json,
): { readonly tool: Json; readonly kind: ApprovalKind; readonly subject: Json } => {
  const given = params["subject"];
  if (isRecord(given)) {
    const tool =
      given["type"] === "tool_call" && isRecord(given["toolCall"]) ? given["toolCall"] : {};
    const kind =
      given["type"] === "command" ? "command" : (KINDS[asText(tool["kind"]) ?? ""] ?? "permission");
    return { tool, kind, subject: fapObject(given) };
  }
  const tool = isRecord(params["toolCall"]) ? params["toolCall"] : {};
  return {
    tool,
    kind: KINDS[asText(tool["kind"]) ?? ""] ?? "permission",
    // v1 sends a bare tool call; it is named the way v2's subject names one.
    subject: { type: "tool_call", tool_call: fapObject(tool) },
  };
};

const optionOf = (options: readonly Json[], kinds: readonly string[]): string | undefined => {
  for (const kind of kinds) {
    const found = options.find((option) => option["kind"] === kind);
    const id = found === undefined ? undefined : asText(found["optionId"]);
    if (id !== undefined) return id;
  }
  return undefined;
};

const anyReject = (options: readonly Json[]): string | undefined =>
  asText(
    options.find((option) => asText(option["kind"])?.startsWith("reject") === true)?.["optionId"],
  );

const chosenOption = (resolved: Resolved): string | undefined =>
  isRecord(resolved.answer) ? asText(resolved.answer["option_id"]) : undefined;

const answerComment = (resolved: Resolved): string | undefined =>
  isRecord(resolved.answer) ? asText(resolved.answer["comment"]) : undefined;

export const askPermission = async (
  io: Pick<PeerIo, "thread" | "raise" | "tell">,
  params: Json,
  withdrawn: Promise<Resolved>,
): Promise<Json> => {
  const { preset, requests } = io.thread;
  const { tool, kind, subject } = subjectOf(params);
  const options = Array.isArray(params["options"]) ? params["options"].filter(isRecord) : [];
  const title =
    requestText(params["title"]) ?? requestText(tool["title"]) ?? "a permission request";
  const allowed = decide(preset, kind) === "allow" ? optionOf(options, ["allow_once"]) : undefined;
  const chosen = allowed ?? optionOf(options, ["reject_once"]) ?? anyReject(options);
  const fallback = {
    preset,
    answer: chosen === undefined ? { answer: { outcome: "cancelled" } } : { option_id: chosen },
  };
  // v1 defines no description; v2, which names a subject, does.
  const description = isRecord(params["subject"]) ? requestText(params["description"]) : undefined;
  const resolved = await io.raise({
    request_kind: "permission",
    approval_kind: kind,
    title,
    ...(description === undefined ? {} : { description }),
    ...(isRecord(params["_meta"]) && requestMetaFits(params["_meta"])
      ? { _meta: params["_meta"] }
      : {}),
    subject,
    options: options.map((option) => ({
      option_id: asText(option["optionId"]) ?? "",
      name: requestText(option["name"]) ?? "",
      option_kind: asText(option["kind"]) ?? "",
      ...(isRecord(option["_meta"]) && requestMetaFits(option["_meta"])
        ? { _meta: option["_meta"] }
        : {}),
    })),
    ...requestPolicy(requests, fallback),
    withdrawn,
  });
  if (resolved.outcome === "auto" || resolved.outcome === "timed_out") {
    const decision = allowed === undefined ? "decline" : "allow";
    const noAllowForm = decide(preset, kind) === "allow" && allowed === undefined;
    io.tell({
      type: "notice",
      text: `${approvalNotice(preset, kind, decision, noAllowForm)}: ${title}`,
    });
  }
  const option = chosenOption(resolved);
  const comment = answerComment(resolved);
  const meta = comment === undefined ? {} : { _meta: { "fap-drivers/reason": comment } };
  return {
    outcome:
      option === undefined
        ? { outcome: "cancelled" }
        : { outcome: "selected", optionId: option, ...meta },
    ...(option === undefined ? meta : {}),
  };
};
