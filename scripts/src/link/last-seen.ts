import { isRecord } from "../core/disk/files.ts";
import type { ErrorBody } from "../core/primitives/result.ts";
import { lastAnswered } from "../device/fleet-memory.ts";
import { recordOf } from "./record.ts";

// When this caller last saw a machine answer, as the records it keeps say: the last hello its link
// record holds (record.ts `checked_at`) and the last fleet read the machine answered
// (device/fleet-memory.ts), whichever is later. A call that never reached its machine says it, so
// a machine that dropped a minute ago is told from one gone for a week without another call.

type Seen = string | null | undefined;

const timeOf = (at: Seen): number => (at ? Date.parse(at) : Number.NaN);

/** The later of two times a machine was seen, either of which may be missing; null for neither. */
export const later = (a: Seen, b: Seen): string | null => {
  const known = [a, b].filter((at): at is string => !Number.isNaN(timeOf(at)));
  return known.reduce<string | null>(
    (best, at) => (best === null || timeOf(at) > timeOf(best) ? at : best),
    null,
  );
};

const lastSeen = async (stateDir: string, device: string): Promise<string | null> => {
  const [record, answered] = await Promise.all([
    recordOf(stateDir, device),
    lastAnswered(stateDir, device),
  ]);
  return later(record?.checked_at, answered);
};

const unreached = ({ code, details }: ErrorBody): boolean => {
  const link = details?.["link"];
  return (
    (code === "device_unavailable" || code === "not_found") &&
    isRecord(link) &&
    link["phase"] === "not_reached"
  );
};

/**
 * `refused` with when `device` was last seen, in `details.last_seen` (null: never) and its
 * message, when it is a refusal of a call that never reached that machine; any other as it is.
 */
export const withLastSeen = async (
  stateDir: string,
  device: string,
  refused: ErrorBody,
): Promise<ErrorBody> => {
  if (!unreached(refused)) return refused;
  const last_seen = await lastSeen(stateDir, device);
  const seen =
    last_seen === null
      ? `${device} was never seen by this caller.`
      : `${device} was last seen ${last_seen}.`;
  return {
    ...refused,
    message: `${refused.message} ${seen}`,
    details: { ...refused.details, last_seen },
  };
};
