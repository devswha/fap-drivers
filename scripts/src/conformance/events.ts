import { ACP_CHECKS } from "./acp.ts";
import { CALL_CHECKS } from "./acp-calls.ts";
import type { Check } from "./clause.ts";
import { e11, e12, e13, e14, e15, e23 } from "./events-requests.ts";
import { e01, e05, e08, e10, e19 } from "./events-stream.ts";

// The event clauses E01 to E27 (references/fap-events.md section 13), one per behaviour the page
// promises. A built clause runs; one for a part the host does not build yet is listed with the
// issue that tracks it and reports `not_built`, so no part of the page is claimed untested.

export const EVENT_CLAUSES = [
  "E01-SEQ",
  "E02-ENTITY",
  "E03-PATCH",
  "E04-ORDER",
  "E05-TURN",
  "E06-IDLE",
  "E07-UNKNOWN",
  "E08-CURSOR",
  "E09-REPLAY",
  "E10-RESUME",
  "E11-PENDING",
  "E12-ONCE",
  "E13-CANCEL",
  "E14-DEADLINE",
  "E15-PRESET",
  "E16-HOOK",
  "E17-DENY",
  "E18-CAPS",
  "E19-DEGRADE",
  "E20-NOINVENT",
  "E21-ACP",
  "E22-GRAPH",
  "E23-ASKED",
  "E24-ANSWERER",
  "E25-CAUSE",
  "E26-INPUT",
  "E27-REST",
] as const;
export type EventClauseId = (typeof EVENT_CLAUSES)[number];

/** Where a part the page names is tracked, until the host builds it. */
export const SPEC_ONLY_ISSUE = "#188";

/** Why each spec-only clause does not run yet. */
export const NOT_BUILT: Readonly<Partial<Record<EventClauseId, string>>> = {
  "E02-ENTITY": "no reducer of entities is built; the host writes upserts and chunks only",
  "E03-PATCH": "no reducer of entities is built, and the host never writes null to clear a field",
  "E04-ORDER": "no reducer of entities is built to keep an entity's position",
  "E06-IDLE": "only the ACP wire tells `state`; no other harness tells one",
  "E07-UNKNOWN":
    "the host writes no `unknown` when it loses sight of a harness; the turn ends `lost`",
  "E16-HOOK": "hooks are not built",
  "E17-DENY": "hooks are not built",
  "E18-CAPS": "capabilities do not list the event kinds a harness tells",
  "E20-NOINVENT": "no clause judges a scraped answer yet; the terminal mapping tells text only",
  "E22-GRAPH": "the thread graph is not built",
  "E24-ANSWERER": "request_answer names every answerer `user`; who answered is not told apart",
  "E25-CAUSE": "turn_started names no cause",
  "E26-INPUT": "an accepted input names its turn, not the message it became",
  "E27-REST": "an attachment declares nothing about acceptance and rest",
};

// On an ACP surface the wire's own clauses prove these; elsewhere nothing tells them.
const onAcp =
  (check: Check, why: string): Check =>
  (kit) =>
    kit.surface?.id.startsWith("acp-") === true
      ? check(kit)
      : Promise.resolve({ verdict: "not_claimed", detail: why });

/** The built clauses, by id. */
export const EVENT_CHECKS: Readonly<Partial<Record<EventClauseId, Check>>> = {
  "E01-SEQ": e01,
  "E05-TURN": e05,
  "E08-CURSOR": e08,
  "E09-REPLAY": onAcp(CALL_CHECKS["A17-SESSIONS"], "only an ACP agent replays an adopted session"),
  "E10-RESUME": e10,
  "E11-PENDING": e11,
  "E12-ONCE": e12,
  "E13-CANCEL": e13,
  "E14-DEADLINE": e14,
  "E15-PRESET": e15,
  "E19-DEGRADE": e19,
  "E21-ACP": onAcp(ACP_CHECKS["A06-UPDATES"], "only an ACP agent sends session/update"),
  "E23-ASKED": e23,
};
