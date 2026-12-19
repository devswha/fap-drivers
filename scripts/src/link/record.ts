import { mkdir, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Settings } from "../core/env.ts";
import { asText, asTexts, readJson, writeJson, type Json } from "../core/files.ts";
import { withOperation } from "../core/operation.ts";
import { Refusal } from "../core/result.ts";
import { checkReachName } from "../core/target.ts";
import type { Hello } from "./link.ts";

// What this caller learned about a device it reached. A pointer holds where a thread lives; this
// holds nothing a pointer could answer. Only the host id is durable: the device name it answers
// to now could point at a different machine tomorrow, and the person, not the record, decides
// whether that is fine. Everything else (which ops its skill answers, at which revision, and
// whether it speaks the link handshake at all) is a cache the next `hello` rewrites.

export type LinkRecord = {
  /** The host the device's last handshake reported; kept until a person confirms a change. */
  readonly host_id?: string;
  /** The ops that host answers; a host without the handshake reports none. */
  readonly ops?: readonly string[];
  readonly skill_head?: string;
  readonly legacy?: boolean;
  readonly checked_at?: string;
};

/** A learned record is worth one `hello` round trip for ten minutes, no longer. */
export const STALE_AFTER_MS = 600_000;

// The record is a caller-side write: while it is written it holds the writer lease of the device
// it learned about, the way a pointer holds its own, so every mutation is an enrolled one.
const enrolled = <T>(settings: Settings, device: string, run: () => Promise<T>): Promise<T> =>
  withOperation(settings, { links: [device] }, run);

export const recordPath = (stateDir: string, device: string): string =>
  join(stateDir, "links", `${checkReachName(device)}.json`);

export const recordOf = async (
  stateDir: string,
  device: string,
): Promise<LinkRecord | undefined> => {
  const json: Json | undefined = await readJson(recordPath(stateDir, device));
  if (json === undefined) return undefined;
  const host_id = asText(json["host_id"]);
  const ops = asTexts(json["ops"]);
  const skill_head = asText(json["skill_head"]);
  const checked_at = asText(json["checked_at"]);
  return {
    ...(host_id === undefined ? {} : { host_id }),
    ...(ops.length === 0 ? {} : { ops }),
    ...(skill_head === undefined ? {} : { skill_head }),
    ...(json["legacy"] === true ? { legacy: true } : {}),
    ...(checked_at === undefined ? {} : { checked_at }),
  };
};

/** Whether `record` was checked recently enough to trust without another `hello`. */
export const fresh = (record: LinkRecord | undefined, now: () => number): boolean =>
  record?.checked_at !== undefined && now() - Date.parse(record.checked_at) < STALE_AFTER_MS;

/** The refusal for an op the device's host does not answer: update the skill there, then retry. */
export const unsupportedOp = (
  device: string,
  op: string,
  record: LinkRecord | undefined,
): Refusal =>
  new Refusal(
    "unsupported",
    `The skill on ${device}${record?.skill_head === undefined ? "" : ` (${record.skill_head})`} does not answer ${op}.`,
    {
      next_action: `Update the skill there with device("${device}").install(), then call again.`,
      details: {
        op,
        ...(record?.skill_head === undefined ? {} : { host_revision: record.skill_head }),
      },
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
 * Writes what one handshake taught. The host id is compared, never overwritten: a hello that
 * reports a different one refuses here, before any call is sent, and leaves the record as it was
 * for the person to look at.
 */
export const learn = async (
  settings: Settings,
  device: string,
  hello: Hello | { readonly legacy: true },
  now: () => number,
): Promise<void> => {
  const path = recordPath(settings.stateDir, device);
  const kept = (await recordOf(settings.stateDir, device))?.host_id;
  const reported = "legacy" in hello ? undefined : hello.host_id;
  if (kept !== undefined && reported !== undefined && kept !== reported) {
    throw changedHost(device, kept, reported, path);
  }
  const host_id = reported ?? kept;
  const record: LinkRecord = {
    ...(host_id === undefined ? {} : { host_id }),
    ...("legacy" in hello
      ? { legacy: true }
      : {
          ops: hello.ops,
          ...(hello.skill_head === undefined ? {} : { skill_head: hello.skill_head }),
        }),
    checked_at: new Date(now()).toISOString(),
  };
  await enrolled(settings, device, async () => {
    await mkdir(dirname(path), { recursive: true });
    await writeJson(path, record);
  });
};

/**
 * After a successful install the host answers new ops, so the volatile half is dropped and the
 * next call learns it again; the host id stays, because an install never changes the machine.
 */
export const dropVolatile = async (settings: Settings, device: string): Promise<void> => {
  const path = recordPath(settings.stateDir, device);
  const record = await recordOf(settings.stateDir, device);
  if (record === undefined) return;
  await enrolled(settings, device, async () => {
    if (record.host_id === undefined) {
      await rm(path, { force: true });
      return;
    }
    await writeJson(path, { host_id: record.host_id });
  });
};
