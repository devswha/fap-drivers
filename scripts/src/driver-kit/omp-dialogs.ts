import { asText } from "../core/disk/files.ts";
import { approvalNotice, decide, type ApprovalKind } from "./approvals.ts";
import type { Preset } from "./capabilities.ts";
import type { Answered, Frame } from "./specs.ts";

// The approval omp raises on its RPC wire under `--approval-mode always-ask`: a `select` titled
// `Allow tool: <tool>` with the options Approve, Approve <tool> for this session and Deny. A
// runner has no human to ask, so the thread's preset answers it (approvals.ts): a file tool is a
// `file_change`, anything else (bash, a fetch, a task) a `command`. Any other dialog is a question
// for a human and is cancelled.
const TITLE = /^Allow tool: (\S+)$/;
const FILE_TOOLS: ReadonlySet<string> = new Set([
  "write",
  "edit",
  "multiedit",
  "patch",
  "notebook_edit",
]);

const kindOf = (tool: string): ApprovalKind => (FILE_TOOLS.has(tool) ? "file_change" : "command");

export const answerOmpDialog = (frame: Frame, preset: Preset): Answered | undefined => {
  if (frame["type"] !== "extension_ui_request") return undefined;
  const method = asText(frame["method"]);
  if (method !== "select" && method !== "confirm" && method !== "input" && method !== "editor")
    return undefined;
  const id = asText(frame["id"]);
  if (id === undefined) return undefined;
  const title = (asText(frame["title"]) ?? method).split("\n")[0] ?? "";
  const tool = method === "select" ? TITLE.exec(title)?.[1] : undefined;
  const kind: ApprovalKind = tool === undefined ? "question" : kindOf(tool);
  const decision = decide(preset, kind);
  const notice = `${approvalNotice(preset, kind, decision)}: ${title}`;
  if (decision === "allow")
    return { reply: { type: "extension_ui_response", id, value: "Approve" }, notice };
  return tool === undefined
    ? { reply: { type: "extension_ui_response", id, cancelled: true }, notice }
    : { reply: { type: "extension_ui_response", id, value: "Deny" }, notice };
};
