import { holds, readOwn, sendStep, type Turn } from "./relay-steps.ts";

// How a new runner finishes a send a dead runner recorded the key of but no answer for. Two omo
// capabilities decide it, each gated on the release that ships it, both unset today:
// - telling the send's own item from an earlier identical one needs a durable item id and a read
//   of the items after it (ITEM_FLOOR_SINCE). A read item's seq is only its place in one answer,
//   and a count of matching items cannot be compared across two runners' reads, so without the id
//   nothing found in the transcript proves this send arrived;
// - sending it again needs omo to deduplicate a repeated key from a fresh process
//   (KEYED_RESEND_SINCE); before that a repeat can deliver twice
//   (code-yeongyu/oh-my-openagent#15011).
// With neither, the turn ends lost, records delivery_unknown and sends nothing.

/**
 * The first omo release whose holder side deduplicates a repeated send key for the life of the
 * session, a repeat from a fresh process included (slice T1a). Unset: omo#14990 is in releases
 * from 5.1.88, but its receipt map is process-local, so a repeat from a fresh process (a new
 * runner) is not yet answered once (code-yeongyu/oh-my-openagent#15011, open). Until a published
 * release carries that, a cut send ends lost and is never resent. Never set to an unreleased one.
 */
export const KEYED_RESEND_SINCE: string | undefined = undefined;

/**
 * The first omo release whose reads give every item a durable id and take `after` (an item id) to
 * answer the items newer than it (slice T1b; omo#15000 closed unmerged, the call landed on dev in
 * code-yeongyu/oh-my-openagent#15967). Unset: no published release carries it (latest 5.1.90).
 * Below it a send records no floor and a cut send stays uncertain.
 */
export const ITEM_FLOOR_SINCE: string | undefined = undefined;

/**
 * The first omo release with threads.messages (slice T1b; omo#15000 closed unmerged, the call
 * landed on dev in code-yeongyu/oh-my-openagent#15924, in no published release yet): the
 * newest messages within a byte budget (at most 1 MiB) with no 60-entry window, truncated with
 * total_items beyond it. Unset until that release ships. Below it a read sees only omo's window
 * (v5.1.83 reader.ts:36 THREAD_TAIL_DEFAULT_ITEMS = 60), and a turn longer than that ends in a window-limit
 * error. Read only on this machine's own device: the leg to another device is not measured yet.
 * Before setting it: check the threads.messages stand-in (tests/support/fake-relay-wire.ts
 * messagesOf) against omo#15924 as merged (budget, truncated, total_items), and update
 * READ_CAPABILITIES["messages"] to cite that release's source lines: tests/fake-read-contract.test.ts
 * fails while it still cites the PR once this has a value.
 */
export const MESSAGES_SINCE: string | undefined = undefined;

const parts = (version: string): number[] | undefined => {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version);
  return match === null ? undefined : match.slice(1).map(Number);
};

/** True when `version` is a release at or after `since`; an unknown or unset one never is. */
export const releasedSince = (version: string | undefined, since: string | undefined): boolean => {
  const have = version === undefined ? undefined : parts(version);
  const need = since === undefined ? undefined : parts(since);
  if (have === undefined || need === undefined) return false;
  for (const [at, wanted] of need.entries()) {
    const got = have[at] ?? 0;
    if (got !== wanted) return got > wanted;
  }
  return true;
};

/** The release gates a recovery is judged under; the driver passes the compiled constants. */
export type Gates = { readonly floor: string | undefined; readonly resend: string | undefined };

export const SHIPPED_GATES: Gates = { floor: ITEM_FLOOR_SINCE, resend: KEYED_RESEND_SINCE };

/** The newest transcript entries a read without a cursor answers (v5.1.83 reader.ts:36). */
export const READ_WINDOW_ITEMS = 60;

const uncertain = async (turn: Turn, key: string, message: string): Promise<Settled> => {
  const error = { code: "delivery_unknown", message };
  await turn.io.record({ phase: "answer", step: "send", key, answer: { kind: "error", error } });
  turn.io.emit({ type: "notice", text: `delivery uncertain: ${message}` });
  return { kind: "lost" };
};

export type Settled =
  | { readonly kind: "delivered" }
  | { readonly kind: "lost" }
  | { readonly kind: "refused"; readonly message: string };

/**
 * Settles a send cut off after `key` was recorded, and records which way it went. `gates` are
 * the release gates: the driver passes SHIPPED_GATES; tests pass their own to reach every side.
 */
export const settleCut = async (
  turn: Turn,
  key: string,
  message: string,
  gates: Gates,
): Promise<Settled> => {
  const floored =
    turn.baseline.after !== undefined && releasedSince(turn.relay.version, gates.floor);
  if (floored) {
    const read = await readOwn(turn);
    if (read.kind === "error")
      return uncertain(
        turn,
        key,
        `its session could not be read after its floor: ${read.error.message}`,
      );
    if (holds(read.json, turn.sent)) {
      const answer = { kind: "ok", json: { recovered: "found_after_floor" } };
      await turn.io.record({ phase: "answer", step: "send", key, answer });
      return { kind: "delivered" };
    }
  }
  if (!releasedSince(turn.relay.version, gates.resend)) {
    return uncertain(
      turn,
      key,
      floored
        ? "The send was cut off and its session does not show it; it is not sent again."
        : "The send was cut off and nothing tells its own item from an earlier one; it is not sent again.",
    );
  }
  const again = await sendStep(turn, "send", key, message);
  return again.kind === "ok"
    ? { kind: "delivered" }
    : { kind: "refused", message: again.error.message };
};
