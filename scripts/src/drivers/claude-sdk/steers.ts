import type { SteerOffer, TurnIo } from "../../driver-kit/contract.ts";
import type { Frame } from "../../driver-kit/specs.ts";
import { asText, asTexts } from "../../core/disk/files.ts";
import { cancelOf, type SdkQuery, type Uuid } from "./load.ts";

export const LATE_STEER = "the steer ran after the turn's first answer, in the same turn";

export type SteerBook = {
  /** Registers an offer and names the uuid its message goes with; undefined once the turn is done. */
  readonly take: (offer: SteerOffer) => Uuid | undefined;
  /** Claude Code took a queued message off its queue. */
  readonly started: (uuid: string | undefined) => void;
  /**
   * At a result: true once every steer of the turn has run to a result or was handed back. The
   * answer true closes the book in the same step, so no steer can join a turn already decided.
   */
  readonly settle: (named: readonly string[]) => Promise<boolean>;
  /** A steer was sent and its run never reached a result. */
  readonly unfinished: () => boolean;
};

// A steer is delivered exactly once. One a result does not name is still queued or already taken
// off the queue: only a cancel the SDK confirms hands it back to the core as the next turn. A
// cancel that answers false or fails is no confirmation, so the steer's own run is awaited in the
// same turn, which ends only at the result that names it.
export const steerBook = (query: SdkQuery, io: Pick<TurnIo, "emit">): SteerBook => {
  const pending = new Map<string, SteerOffer>();
  const awaited = new Set<string>();
  let done = false;
  // Messages Claude Code took off its queue since the last result: that run's result answers them,
  // whichever of their uuids it echoes.
  const running = new Set<string>();
  const ack = (uuid: string): void => {
    const offer = pending.get(uuid);
    if (offer === undefined) return;
    pending.delete(uuid);
    offer.ack();
  };
  const cancelled = async (uuid: string): Promise<boolean> => {
    const cancel = cancelOf(query);
    if (cancel === undefined) return false;
    try {
      return (await cancel(uuid)) === true;
    } catch (error) {
      io.emit({ type: "notice", text: `the steer could not be cancelled: ${String(error)}` });
      return false;
    }
  };
  return {
    take: (offer) => {
      if (done) return undefined;
      const uuid = crypto.randomUUID();
      pending.set(uuid, offer);
      return uuid;
    },
    started: (uuid) => {
      if (uuid === undefined) return;
      running.add(uuid);
      ack(uuid);
    },
    settle: async (named) => {
      const answered = [...named, ...running];
      running.clear();
      for (const uuid of answered) {
        ack(uuid);
        awaited.delete(uuid);
      }
      for (const [uuid, offer] of [...pending]) {
        if (awaited.has(uuid)) continue;
        if (await cancelled(uuid)) {
          pending.delete(uuid);
          offer.refuse();
        } else {
          awaited.add(uuid);
          io.emit({ type: "notice", text: LATE_STEER });
        }
      }
      done = pending.size === 0 && awaited.size === 0;
      return done;
    },
    unfinished: () => pending.size > 0 || awaited.size > 0,
  };
};

/** The user messages a result answers: the list, and the single echo older producers send. */
export const namedBy = (frame: Frame): string[] => {
  const one = asText(frame["user_message_uuid"]);
  return [...asTexts(frame["user_message_uuids"]), ...(one === undefined ? [] : [one])];
};

// For a recovery from the raw record: a message Claude Code started after the record's last result
// means the record stops inside a steer's run, so its last answer is not the turn's. A message
// started before a result was answered by it, whatever uuids that result echoes.
export const cutShort = (frames: readonly Frame[]): boolean => {
  const answered = new Set<string>();
  let started: string | undefined;
  for (const frame of frames) {
    if (frame["type"] === "command_lifecycle" && frame["state"] === "started") {
      started = asText(frame["command_uuid"]);
    }
    if (frame["type"] !== "result") continue;
    for (const uuid of namedBy(frame)) answered.add(uuid);
    started = undefined;
  }
  return started !== undefined && !answered.has(started);
};
