import { asText, isRecord, type TurnStatus } from "../../../sdk.ts";
import type { Io } from "./people.ts";

// A wait for one turn, made of thread_read calls with `wait_ms`: each read waits on the thread's
// host for at most READ_LIMIT_MS, then answers how long it waited (`wait.waited_ms`) and whether
// the thread went quiet (`wait.ended`). A wait spends its budget by what the reads report, never
// by a clock read here.

export const READ_LIMIT_MS = 600_000;

const EXIT = {
  success: 0,
  error: 1,
  canceled: 1,
  interrupted: 1,
  lost: 1,
  queued: 2,
  running: 2,
} as const satisfies Record<TurnStatus, 0 | 1 | 2>;

export type Turn = {
  readonly turn_id: string;
  readonly status: TurnStatus;
  readonly response: string | undefined;
  readonly error: string | undefined;
};

type Seen = {
  /** The whole read result, which --json prints. */
  readonly read: unknown;
  /** The thread's newest turn. */
  readonly turn: Turn | undefined;
  readonly waited_ms: number;
  readonly quiet: boolean;
};

/**
 * `unseen`: the thread went quiet, but the newest turn a read shows is not the one waited for
 * (another caller sent after it), so its outcome cannot be told from a read.
 */
export type Waited =
  | { readonly kind: "ended"; readonly seen: Seen; readonly turn: Turn }
  | { readonly kind: "unseen"; readonly seen: Seen; readonly turn_id: string | undefined }
  | { readonly kind: "open"; readonly seen: Seen; readonly waited_ms: number };

export const fieldOf = (value: unknown, key: string): unknown =>
  isRecord(value) ? value[key] : undefined;
export const textOf = (value: unknown, key: string): string | undefined =>
  asText(fieldOf(value, key));
// A face reaches the core only through the SDK, so it closes a switch with its own assertNever.
export const unreachable = (value: never): never => {
  throw new TypeError(`unexpected variant: ${JSON.stringify(value)}`);
};

const isStatus = (value: unknown): value is TurnStatus =>
  typeof value === "string" && Object.hasOwn(EXIT, value);

const turnOf = (value: unknown): Turn | undefined => {
  const turn_id = textOf(value, "turn_id");
  const status = fieldOf(value, "status");
  if (turn_id === undefined || !isStatus(status)) return undefined;
  return { turn_id, status, response: textOf(value, "response"), error: textOf(value, "error") };
};

const seenOf = (read: unknown, asked_ms: number): Seen => {
  const wait = fieldOf(read, "wait");
  const waited = fieldOf(wait, "waited_ms");
  return {
    read,
    turn: turnOf(fieldOf(read, "turn")),
    waited_ms: typeof waited === "number" ? waited : asked_ms,
    quiet: fieldOf(wait, "ended") === true,
  };
};

/**
 * Reads the thread until the turn `turn_id` has ended, or `budget_ms` of waiting has passed.
 * Without a turn id (a steer the host had not settled yet) the turn is the newest one once the
 * thread is quiet.
 */
export const awaitTurn = async (
  read: (wait_ms: number) => Promise<unknown>,
  turn_id: string | undefined,
  budget_ms: number,
): Promise<Waited> => {
  let waited_ms = 0;
  for (;;) {
    const asked_ms = Math.min(budget_ms - waited_ms, READ_LIMIT_MS);
    const seen = seenOf(await read(asked_ms), asked_ms);
    const { turn } = seen;
    const ours =
      turn !== undefined && (turn_id === undefined ? seen.quiet : turn.turn_id === turn_id);
    if (ours && EXIT[turn.status] !== 2) return { kind: "ended", seen, turn };
    if (seen.quiet) return { kind: "unseen", seen, turn_id };
    waited_ms += seen.waited_ms;
    if (waited_ms >= budget_ms) return { kind: "open", seen, waited_ms };
  }
};

const said = (turn: Turn | undefined): string =>
  turn === undefined
    ? "no turn"
    : `turn ${turn.turn_id} ${turn.status}${turn.error === undefined ? "" : `: ${turn.error}`}`;

export const report = (waited: Waited, asJson: boolean, io: Io): number => {
  const { seen } = waited;
  if (asJson) io.out(JSON.stringify(seen.read, null, 2));
  switch (waited.kind) {
    case "ended": {
      const code = EXIT[waited.turn.status];
      const response = waited.turn.response ?? "";
      if (!asJson && (code === 0 || response !== "")) io.out(response);
      if (code !== 0) io.err(said(waited.turn));
      return code;
    }
    case "unseen":
      io.err(
        `turn ${waited.turn_id ?? "(not named)"} ended, but the newest is ${said(seen.turn)}: ` +
          "read the thread for the outcome",
      );
      return 1;
    case "open": {
      const thread = fieldOf(seen.read, "thread");
      const name = textOf(thread, "name") ?? textOf(thread, "thread") ?? "";
      const state = textOf(thread, "status") ?? "open";
      io.err(`waited ${waited.waited_ms} ms: thread ${name} is ${state}, ${said(seen.turn)}`);
      return 2;
    }
    default:
      return unreachable(waited);
  }
};
