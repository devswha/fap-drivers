import { asText, isRecord } from "../../core/disk/files.ts";
import type { VocabularyBody } from "../../core/events/vocabulary.ts";
import type { HarnessEvent } from "../../driver-kit/contract.ts";
import type { Frame } from "../../driver-kit/specs.ts";
import type { AcpVersion } from "./capabilities.ts";
import { foldUpdate, newFold, type Fold } from "./updates.ts";
import { foldUpdateV2 } from "./updates-v2.ts";

// ACP delivers a child session's updates on the parent's connection under the child's own
// `sessionId`, once the parent announced it with `subagent_update` (fap#11). Each is folded with
// the child's own fold and said as the child's, so the core writes it to the child's thread.

/** The children a session announced, each with the fold of its own updates. */
export type Children = Map<string, Fold>;

const announce = (children: Children, event: VocabularyBody): void => {
  if (event.kind !== "subagent" || event.thread === "" || children.has(event.thread)) return;
  children.set(event.thread, newFold(`sub-${event.thread}`));
};

/**
 * Reads one frame of the agent's: a `subagent_update` announces its child, whichever session it is
 * on (a nested child is announced on its own parent), and an update of an announced child is the
 * event it answers, said as that child's. Any other frame answers undefined.
 */
export const childEvent = (
  children: Children,
  frame: Frame,
  version: AcpVersion,
): HarnessEvent | undefined => {
  const params = frame["params"];
  if (frame["method"] !== "session/update" || !isRecord(params)) return undefined;
  const session = asText(params["sessionId"]);
  const update = params["update"];
  if (session === undefined || !isRecord(update)) return undefined;
  const fold = children.get(session);
  if (fold === undefined) {
    if (update["sessionUpdate"] === "subagent_update")
      announce(children, foldUpdate(update, newFold("announce")));
    return undefined;
  }
  const event = version === "v2" ? foldUpdateV2(update, fold) : foldUpdate(update, fold);
  announce(children, event);
  return { type: "vocabulary", event, subagent: session };
};

/** The child a request of the agent's names as its session, when it is an announced child. */
export const childOf = (children: Children, params: Readonly<Record<string, unknown>>) => {
  const session = asText(params["sessionId"]);
  return session !== undefined && children.has(session) ? session : undefined;
};
