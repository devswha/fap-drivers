import type { Preset } from "./capabilities.ts";

// A runner has no human to ask, so every approval or question a harness raises is answered here,
// by the thread's preset, the same way for every harness and surface.
export const APPROVAL_KINDS = [
  "command",
  "file_change",
  "permission",
  "question",
  "other",
] as const;
export type ApprovalKind = (typeof APPROVAL_KINDS)[number];

export type Decision = "allow" | "decline";

// full-access allows everything but a question, which only a human could answer. accept-edits
// allows file changes. auto declines whatever the harness still asks: its own policy already let
// through what it could prove safe. read-only allows nothing.
const ALLOWED: Readonly<Record<Preset, readonly ApprovalKind[]>> = {
  "full-access": ["command", "file_change", "permission", "other"],
  "accept-edits": ["file_change"],
  auto: [],
  "read-only": [],
};

export const decide = (preset: Preset, kind: ApprovalKind): Decision =>
  ALLOWED[preset].includes(kind) ? "allow" : "decline";

/** The `notice` event text every decision is reported with, e.g. `declined command (read-only)`. */
/** `no_allow_form`: the harness offers no way to allow this request, so it is declined whatever the table says. */
export const approvalNotice = (
  preset: Preset,
  kind: ApprovalKind,
  decision: Decision,
  no_allow_form = false,
): string =>
  `${decision === "allow" ? "allowed" : "declined"} ${kind} (${preset})${no_allow_form ? ": no allow form" : ""}`;
