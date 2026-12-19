import { isThreadId } from "../primitives/ids.ts";
import type { Settings } from "../env-secrets/env.ts";
import { Refusal } from "../primitives/result.ts";
import { loadRecords, type ThreadRecord } from "./store.ts";

export type Scope = { readonly workspace: string; readonly all: boolean };

const PREFIX_MIN = 8;
const DEVICE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;

export const isDeviceName = (device: string): boolean => DEVICE_NAME.test(device);

// A name the reach's own roster lists (`builder[CLI]`) goes to the reach as one argv element, never
// into a shell line: such names may also carry '[', ']', '@' and ':'. A name a caller types is
// checked as a device name first (machines.ts takes no other as given).
const REACH_NAME = /^[A-Za-z0-9][A-Za-z0-9._\-[\]@:]{0,126}$/;

export const checkReachName = (device: string): string => {
  if (REACH_NAME.test(device)) return device;
  throw new Refusal("invalid_arguments", `"${device}" is not a machine name the reach takes.`, {
    next_action: "Pass a machine name from devices().",
  });
};

export const requireWholeId = (thread: string): string => {
  if (isThreadId(thread)) return thread;
  throw new Refusal("not_found", "A device-qualified address requires a whole thread ID.", {
    details: { thread, reason: "not_a_whole_id" },
  });
};

export type Address = { readonly device?: string; readonly thread: string };

/** `<device>/<thread>` names a thread on another machine; anything without `/` is local first. */
export const parseAddress = (target: string): Address => {
  const slash = target.indexOf("/");
  if (slash === -1) return { thread: target };
  const thread = target.slice(slash + 1);
  if (thread === "") {
    throw new Refusal("invalid_arguments", `"${target}" names no thread after the device.`);
  }
  if (slash === 0) throw new Refusal("invalid_arguments", "A qualified address needs a machine.");
  return { device: target.slice(0, slash), thread: requireWholeId(thread) };
};

const pick = (matches: readonly ThreadRecord[], target: string): ThreadRecord | undefined => {
  const [only, ...others] = matches;
  if (others.length > 0) {
    throw new Refusal("ambiguous_target", `"${target}" matches ${matches.length} threads.`, {
      next_action: "Pass one candidate's thread value.",
      details: { candidates: matches.map(({ thread, name }) => ({ thread, name })) },
    });
  }
  return only;
};

const exactIn = (records: readonly ThreadRecord[], target: string, scope: Scope) => {
  const exact = records.find((record) => record.thread === target);
  if (exact !== undefined) {
    if (scope.all || exact.workspace === scope.workspace) return exact;
    throw new Refusal("scope_denied", `Thread ${target} belongs to another workspace.`, {
      next_action: "Pass all_scope: true to address it.",
      details: { workspace: exact.workspace, reason: "workspace_scope" },
    });
  }
  return undefined;
};

export const findId = (
  records: readonly ThreadRecord[],
  id: string,
  scope: Scope,
): ThreadRecord => {
  const row = exactIn(records, id, scope);
  if (row) return row;
  throw new Refusal("not_found", `No thread has ID ${id}.`, { details: { reason: "no_thread" } });
};

export const findThread = (
  records: readonly ThreadRecord[],
  target: string,
  scope: Scope,
): ThreadRecord => {
  const visible = scope.all
    ? records
    : records.filter((record) => record.workspace === scope.workspace);
  const exact = exactIn(records, target, scope);
  if (exact) return exact;
  const open = visible.filter((record) => record.closed_at === undefined);
  const found =
    pick(
      open.filter((record) => record.alias === target),
      target,
    ) ??
    pick(
      open.filter((record) => record.name === target),
      target,
    ) ??
    (target.length >= PREFIX_MIN
      ? pick(
          visible.filter((record) => record.thread.startsWith(target)),
          target,
        )
      : undefined);
  if (found !== undefined) return found;
  throw new Refusal("not_found", `No visible thread matches "${target}".`, {
    next_action: "Call thread_list and pass a row's thread value.",
    details: { reason: "no_thread", visible: open.map((record) => record.thread) },
  });
};

export type Located = { readonly record: ThreadRecord; readonly others: readonly ThreadRecord[] };

export const locate = async (
  settings: Pick<Settings, "stateDir" | "workspace" | "received" | "selected">,
  target: string,
  all: boolean | undefined,
): Promise<Located> => {
  const records = await loadRecords(settings.stateDir);
  const scope = { workspace: settings.workspace, all: all === true };
  const record =
    settings.selected?.asked === target
      ? findId(records, settings.selected.id, scope)
      : target.startsWith("local/")
        ? findId(records, requireWholeId(target.slice(6)), scope)
        : settings.received === "exact"
          ? findId(records, requireWholeId(target), scope)
          : findThread(records, target, scope);
  return { record, others: records.filter((other) => other.thread !== record.thread) };
};

export const requireOpen = (record: ThreadRecord): ThreadRecord => {
  if (record.closed_at === undefined && record.closing_at === undefined) return record;
  const state = record.closed_at === undefined ? "closing" : "closed";
  throw new Refusal("closed", `Thread ${record.thread} is ${state}.`, {
    next_action: "Create a new thread with thread_create.",
  });
};

export const checkNames = (
  others: readonly ThreadRecord[],
  wanted: { readonly name?: string; readonly alias?: string },
): void => {
  const open = others.filter((record) => record.closed_at === undefined);
  // findThread looks a word up as an alias, then as a name, so the two are one namespace: a word
  // another live thread holds either way is refused, by the code of how that thread holds it.
  for (const word of [wanted.alias, wanted.name]) {
    if (word === undefined) continue;
    const holder = open.find((record) => record.alias === word);
    if (holder !== undefined) {
      throw new Refusal("alias_taken", `Alias "${word}" belongs to ${holder.thread}.`, {
        details: { holder: holder.thread },
      });
    }
    const namesake = open.find((record) => record.name === word);
    if (namesake !== undefined) {
      throw new Refusal("name_conflict", `A thread named "${word}" already exists.`, {
        details: { holder: namesake.thread },
      });
    }
  }
};

/** A stored owner is a concrete ID; a key cannot redirect an exact request. */
export const ownerAddress = (
  asked: string,
  id: string,
  place: Pick<Settings, "received" | "selected">,
): string => {
  if (
    (place.selected?.asked === asked && place.selected.id !== id) ||
    (place.received === "exact" && asked !== id && asked !== `local/${id}`) ||
    (asked.startsWith("local/") && asked.slice(6) !== id)
  )
    throw new Refusal("idempotency_conflict", "The key belongs to another thread.", {
      details: { reason: "other_thread" },
    });
  return `local/${requireWholeId(id)}`;
};
