import { mkdir, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { ACCESS, type Access } from "../core/env-secrets/access.ts";
import type { Settings } from "../core/env-secrets/env.ts";
import { PRESETS, type Preset } from "../driver-kit/capabilities.ts";
import { asText, asTexts, isRecord, readJson, writeJson, type Json } from "../core/disk/files.ts";
import { withOperation } from "../core/receipts/operation.ts";
import { Refusal } from "../core/primitives/result.ts";
import { checkReachName } from "../core/thread-store/target.ts";
import { takeLock } from "../device/pointer-lock.ts";
import type { Hello } from "./link.ts";

// What this caller learned about a device it reached. A pointer holds where a thread lives; this
// holds nothing a pointer could answer. Only the host id is durable: the device name it answers
// to now could point at a different machine tomorrow, and the person, not the record, decides
// whether that is fine. Everything else (which ops its skill answers, at which revision, and
// whether it speaks the link handshake at all) is a cache the next `hello` rewrites, beside which
// relay devices the host named as its own when it was last asked (device/machine-probe.ts).

/**
 * The route this caller took to the device (link/select.ts) and the pipe it tried: the pipe, or
 * the per-call route because the device's skill has no `link serve` (`old_skill`).
 */
export type RouteChoice = {
  readonly kind: "pipe" | "exec";
  readonly via: string;
  readonly reason?: "old_skill";
  readonly at: string;
};

/** The relay device ids the host named as its own (none: it is no relay device), and when. */
type RelayAnswer = { readonly ids: readonly string[]; readonly at: string };

export type LinkRecord = {
  /** The host the device's last handshake reported; kept until a person confirms a change. */
  readonly host_id?: string;
  /** The ops that host answers; a host without the handshake reports none. */
  readonly ops?: readonly string[];
  /** The host's ceilings as its last hello reported them (core/env-secrets/access.ts). */
  readonly access?: Access;
  readonly preset_ceiling?: Preset;
  readonly skill_head?: string;
  readonly secrets?: boolean;
  readonly legacy?: boolean;
  readonly checked_at?: string;
  readonly route?: RouteChoice;
  readonly relay?: RelayAnswer;
};

/** A learned record is worth one `hello` round trip for ten minutes, no longer. */
export const STALE_AFTER_MS = 600_000;

export const recordPath = (stateDir: string, device: string): string =>
  join(stateDir, "links", `${checkReachName(device)}.json`);

const routeOf = (json: unknown): RouteChoice | undefined => {
  if (!isRecord(json)) return undefined;
  const { kind, reason } = json;
  const via = asText(json["via"]);
  const at = asText(json["at"]);
  if ((kind !== "pipe" && kind !== "exec") || via === undefined || at === undefined)
    return undefined;
  return { kind, via, ...(reason === "old_skill" ? { reason } : {}), at };
};

const relayOf = (json: unknown): RelayAnswer | undefined => {
  if (!isRecord(json) || !Array.isArray(json["ids"])) return undefined;
  const at = asText(json["at"]);
  return at === undefined ? undefined : { ids: asTexts(json["ids"]), at };
};

/** What the record of `device` holds, as a reader outside any update reads it. */
export const recordOf = async (
  stateDir: string,
  device: string,
): Promise<LinkRecord | undefined> => {
  const json: Json | undefined = await readJson(recordPath(stateDir, device));
  if (json === undefined) return undefined;
  const host_id = asText(json["host_id"]);
  const ops = asTexts(json["ops"]);
  const access = ACCESS.find((level) => level === json["access"]);
  const preset_ceiling = PRESETS.find((preset) => preset === json["preset_ceiling"]);
  const skill_head = asText(json["skill_head"]);
  const checked_at = asText(json["checked_at"]);
  const route = routeOf(json["route"]);
  const relay = relayOf(json["relay"]);
  return {
    ...(host_id === undefined ? {} : { host_id }),
    ...(ops.length === 0 ? {} : { ops }),
    ...(access === undefined ? {} : { access }),
    ...(preset_ceiling === undefined ? {} : { preset_ceiling }),
    ...(skill_head === undefined ? {} : { skill_head }),
    ...(json["secrets"] === true ? { secrets: true } : {}),
    ...(json["legacy"] === true ? { legacy: true } : {}),
    ...(checked_at === undefined ? {} : { checked_at }),
    ...(route === undefined ? {} : { route }),
    ...(relay === undefined ? {} : { relay }),
  };
};

// The record is a caller-side write: while it is written it holds the writer lease of the device
// it learned about, the way a pointer holds its own, so every mutation is an enrolled one. A lease
// only registers its writer, so an update also holds the record's lock (device/pointer-lock.ts)
// from its read to its write: another update waits, then reads what this one wrote, and no fact
// either records is written over. `change` answers the record to write, or nothing to remove it.
const updated = (
  settings: Settings,
  device: string,
  change: (record: LinkRecord | undefined) => LinkRecord | undefined,
): Promise<void> =>
  withOperation(settings, { links: [device] }, async () => {
    const path = recordPath(settings.stateDir, device);
    await mkdir(dirname(path), { recursive: true });
    const release = await takeLock(dirname(path), `${basename(path)}.lock`);
    try {
      const record = change(await recordOf(settings.stateDir, device));
      if (record === undefined) await rm(path, { force: true });
      else await writeJson(path, record);
    } finally {
      await release();
    }
  });

/** Whether `record` was checked recently enough to trust without another `hello`. */
export const fresh = (record: LinkRecord | undefined, now: () => number): boolean =>
  record?.checked_at !== undefined && now() - Date.parse(record.checked_at) < STALE_AFTER_MS;

/**
 * The refusal for an op the device's host does not answer: update the skill there, then retry. It
 * names the host's revision, the commit its skill runs, or null when that could not be learned.
 */
export const unsupportedOp = (device: string, op: string, revision: string | undefined): Refusal =>
  new Refusal(
    "unsupported",
    `The skill on ${device}${revision === undefined ? "" : ` (${revision})`} does not answer ${op}.`,
    {
      next_action: `Update the skill there with device("${device}").install(), then call again.`,
      details: { op, host_revision: revision ?? null },
    },
  );

const changedHost = (device: string, kept: string, reported: string, path: string): Refusal =>
  new Refusal(
    "device_unavailable",
    `The machine behind ${device} changed: it reports a different host id.`,
    {
      next_action: `Once you have confirmed that machine, remove ${path} and call again.`,
      details: {
        device,
        reason: "host_changed",
        recorded_host_id: kept,
        reported_host_id: reported,
      },
    },
  );

/**
 * Writes what one handshake taught over the record as it stands in the update, so a fact another
 * writer recorded before then is kept. The host id is compared, never overwritten: a hello that
 * reports a different one refuses here, before any call is sent, and leaves the record as it was
 * for the person to look at. A handshake on the per-call route names it in `rode`, the route this
 * caller chose, and writes it unless the record already keeps the per-call route (an old skill's
 * fall back among them).
 */
export const learn = (
  settings: Settings,
  device: string,
  hello: Hello | { readonly legacy: true },
  now: () => number,
  rode?: Omit<RouteChoice, "at">,
): Promise<void> =>
  updated(settings, device, (before) => {
    const kept = before?.host_id;
    const reported = "legacy" in hello ? undefined : hello.host_id;
    if (kept !== undefined && reported !== undefined && kept !== reported) {
      throw changedHost(device, kept, reported, recordPath(settings.stateDir, device));
    }
    const host_id = reported ?? kept;
    const route =
      rode === undefined || before?.route?.kind === "exec"
        ? before?.route
        : { ...rode, at: new Date(now()).toISOString() };
    return {
      ...(host_id === undefined ? {} : { host_id }),
      ...("legacy" in hello
        ? { legacy: true }
        : {
            ops: hello.ops,
            access: hello.access,
            preset_ceiling: hello.preset_ceiling,
            ...(hello.secrets === true ? { secrets: true } : {}),
            ...(hello.skill_head === undefined ? {} : { skill_head: hello.skill_head }),
          }),
      checked_at: new Date(now()).toISOString(),
      // What the host, whose id it has just confirmed, said of its relay devices stays.
      ...(route === undefined ? {} : { route }),
      ...(before?.relay === undefined ? {} : { relay: before.relay }),
    };
  });

// One more fact written beside what the record holds.
const remember = (
  settings: Settings,
  device: string,
  fact: Pick<LinkRecord, "route" | "relay" | "skill_head">,
): Promise<void> => updated(settings, device, (record) => ({ ...record, ...fact }));

/** Writes the route this caller chose for the device beside what its handshakes taught. */
export const chooseRoute = (
  settings: Settings,
  device: string,
  route: Omit<RouteChoice, "at">,
  now: () => number,
): Promise<void> =>
  remember(settings, device, { route: { ...route, at: new Date(now()).toISOString() } });

/**
 * Writes the revision a host from before the handshake reported through its fleet_local, which
 * its hello cannot: it is volatile like the rest, so the next handshake drops it.
 */
export const learnRevision = (
  settings: Settings,
  device: string,
  skill_head: string,
): Promise<void> => remember(settings, device, { skill_head });

/** Writes the relay device ids the host named as its own when it was asked just now. */
export const learnRelay = (
  settings: Settings,
  device: string,
  ids: readonly string[],
  now: () => number,
): Promise<void> =>
  remember(settings, device, { relay: { ids, at: new Date(now()).toISOString() } });

/** The relay device ids the host named as its own, when it named them in the last ten minutes. */
export const keptRelay = (
  record: LinkRecord | undefined,
  now: () => number,
): readonly string[] | undefined =>
  record?.relay !== undefined && now() - Date.parse(record.relay.at) < STALE_AFTER_MS
    ? record.relay.ids
    : undefined;

/**
 * Whether the per-call route this caller chose because `via` found a skill without `link serve`
 * still stands: for ten minutes it is taken without trying that pipe again.
 */
export const keptOldSkill = (
  record: LinkRecord | undefined,
  via: string,
  now: () => number,
): boolean =>
  record?.route?.reason === "old_skill" &&
  record.route.via === via &&
  now() - Date.parse(record.route.at) < STALE_AFTER_MS;

/**
 * After a successful install the host answers new ops, so the volatile half is dropped and the
 * next call learns it again; the host id stays, because an install never changes the machine.
 */
export const dropVolatile = (settings: Settings, device: string): Promise<void> =>
  updated(settings, device, (record) =>
    record?.host_id === undefined ? undefined : { host_id: record.host_id },
  );
