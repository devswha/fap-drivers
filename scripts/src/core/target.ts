import type { Settings } from "./env.ts";
import { Refusal } from "./result.ts";
import { loadRecords, type ThreadRecord } from "./store.ts";

export type Scope = { readonly workspace: string; readonly all: boolean };

const PREFIX_MIN = 8;
const DEVICE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;

export const isDeviceName = (device: string): boolean => DEVICE_NAME.test(device);

// A device name ends up in an argv and in a shell line on the reach, so only names that need no
// quoting anywhere get that far.
export const checkDevice = (device: string): string => {
  if (isDeviceName(device)) return device;
  throw new Refusal("invalid_arguments", `"${device}" is not a device name.`, {
    next_action: "Pass a machine name from devices(): letters, digits, '.', '_' and '-'.",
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
  return { device: checkDevice(target.slice(0, slash)), thread };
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

export const findThread = (
  records: readonly ThreadRecord[],
  target: string,
  scope: Scope,
): ThreadRecord => {
  const visible = scope.all
    ? records
    : records.filter((record) => record.workspace === scope.workspace);
  const exact = records.find((record) => record.thread === target);
  if (exact !== undefined) {
    if (visible.includes(exact)) return exact;
    throw new Refusal("scope_denied", `Thread ${target} belongs to another workspace.`, {
      next_action: "Pass all_scope: true to address it.",
      details: { workspace: exact.workspace },
    });
  }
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
    details: { visible: open.map((record) => record.thread) },
  });
};

export type Located = { readonly record: ThreadRecord; readonly others: readonly ThreadRecord[] };

export const locate = async (
  settings: Settings,
  target: string,
  all: boolean | undefined,
): Promise<Located> => {
  const records = await loadRecords(settings.stateDir);
  const record = findThread(records, target, { workspace: settings.workspace, all: all === true });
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
  const holder = open.find((record) => wanted.alias !== undefined && record.alias === wanted.alias);
  if (holder !== undefined) {
    throw new Refusal("alias_taken", `Alias "${holder.alias}" belongs to ${holder.thread}.`, {
      details: { holder: holder.thread },
    });
  }
  const namesake = open.find((record) => wanted.name !== undefined && record.name === wanted.name);
  if (namesake !== undefined) {
    throw new Refusal("name_conflict", `A thread named "${namesake.name}" already exists.`, {
      details: { holder: namesake.thread },
    });
  }
};
