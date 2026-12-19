import { existsSync, readFileSync, watch, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { heldFile } from "../../src/conformance/protocol.ts";
import { isRecord, type Json } from "../../src/core/disk/files.ts";

// The recorded relay wire the omo fakes answer from, and the shapes of their answers.

export const WIRE = join(import.meta.dir, "..", "fixtures", "wire");
export const RECORDED_ID = "00000000-0000-4000-8000-000000000001";

export type Reply = { readonly code: number; readonly json: unknown };

export const fixture = (name: string): Json => {
  const json: unknown = JSON.parse(readFileSync(join(WIRE, `relay-${name}.json`), "utf8"));
  return isRecord(json) ? json : {};
};
export const listOf = (value: unknown): Json[] =>
  Array.isArray(value) ? value.filter(isRecord) : [];
export const recordedItems = listOf(fixture("read")["items"]);
export const parts = (text: string, extra: Json = {}): string =>
  JSON.stringify([{ text, type: "text", ...extra }]);

export const ok = (json: Json): Reply => ({ code: 0, json });
export const refusal = (reason: string, code = "refused"): Reply => ({
  code: 3,
  json: { kind: "error", error: { code, message: reason, details: { reason } } },
});

export const waitFor = (folders: readonly string[], done: () => boolean): Promise<void> =>
  new Promise((resolve) => {
    const watchers = [...new Set(folders)].map((folder) => watch(folder, check));
    function check(): void {
      if (!done()) return;
      for (const watcher of watchers) watcher.close();
      resolve();
    }
    check();
  });

/** The release gates a read capability can wait on (src/driver-kit/relay-recover.ts). */
export type ReadGate = "ITEM_FLOOR_SINCE" | "MESSAGES_SINCE";

export type ReadCapability = {
  /** What omo source provides it: `v<release> <file>:<line> ...`, or `omo PR <n>` while gated. */
  readonly cites: string;
  readonly gate?: ReadGate;
};

/**
 * Every read capability this fake offers, with the omo source line that provides it, each named
 * with the omo release it was read at (omo-senpi src/components/thread), or, for one that waits
 * on a release gate, the omo PR that brings it. tests/fake-read-contract.test.ts fails on a read
 * option the fake honours that is not listed, and on a gated entry still citing a PR once its
 * gate has a release: a fake that reads more than omo ships passes tests omo would fail.
 */
export const READ_CAPABILITIES: Readonly<Record<string, ReadCapability>> = {
  window: {
    cites:
      "v5.1.83 reader.ts:36 THREAD_TAIL_DEFAULT_ITEMS = 60; v5.1.83 reader.ts:376 a cursorless read takes the newest 60 entries (floor = length - 60)",
  },
  byte_budget: {
    cites:
      "v5.1.83 reader.ts:378 takeWithinBudget(entries.slice(floor, end), maxBytes, 'end'): the newest entries of the window that fit",
  },
  truncated: {
    cites:
      "v5.1.83 reader.ts:380 truncated = start > floor: the budget cut inside the window, never below it",
  },
  cursor: {
    cites:
      "v5.1.83 tools/read-ops.ts:131 a cursor pages the older part of the first read's window; v5.1.83 reader.ts:385 the older cursor carries the window floor and stops there",
  },
  seq: {
    cites:
      "v5.1.83 tools/read-item.ts:19 seq: index + 1 inside one answer, no position in the session",
  },
  after: {
    cites:
      "omo PR 15967 (slice T1b): a durable item id and read({ after }); FAKE_RELAY_ITEM_IDS=1 only",
    gate: "ITEM_FLOOR_SINCE",
  },
  messages: {
    cites:
      "omo PR 15924 (slice T1b): threads.messages, the newest messages within max_bytes (at most 1 MiB), no 60-entry window, truncated with total_items when more exists",
    gate: "MESSAGES_SINCE",
  },
};

const SOURCE_LINE = /^v(\d+\.\d+\.\d+) \S+\.ts:\d+/;

/**
 * What is wrong with `capabilities` under `gates` (each gate's release, or undefined while it is
 * unset): every entry cites a release-named source line, except a gated entry whose gate is
 * unset, which may cite its omo PR; once that gate has a release, it must cite lines at it.
 */
export const capabilityProblems = (
  capabilities: Readonly<Record<string, ReadCapability>>,
  gates: Readonly<Record<ReadGate, string | undefined>>,
): string[] =>
  Object.entries(capabilities).flatMap(([name, { cites, gate }]) => {
    const release = gate === undefined ? undefined : gates[gate];
    if (gate !== undefined && release === undefined) {
      return /omo PR \d+/.test(cites) || SOURCE_LINE.test(cites) ? [] : [`${name}: cites nothing`];
    }
    const cited = SOURCE_LINE.exec(cites)?.[1];
    if (cited === undefined) return [`${name}: cites no release-named source line`];
    if (release !== undefined && cited !== release) {
      return [`${name}: ${gate} is ${release}, but it cites v${cited}`];
    }
    return [];
  });

/**
 * threads.messages as omo PR 15924 answers it (READ_CAPABILITIES["messages"]): the newest messages
 * that fit the budget, FAKE_RELAY_MESSAGES_FIT of them (all by default), `truncated` with
 * `total_items` when the session holds more.
 */
export const messagesOf = (
  env: Readonly<Record<string, string | undefined>>,
  thread: string,
  all: readonly Json[],
): Reply => {
  const fit = Number(env["FAKE_RELAY_MESSAGES_FIT"] ?? "0");
  const from = fit > 0 ? Math.max(0, all.length - fit) : 0;
  return ok({
    kind: "ok",
    thread,
    items: all.slice(from).map((item, at) => {
      const { seq: _seq, ...rest } = item;
      return { ...rest, seq: at + 1 };
    }),
    truncated: from > 0,
    ...(from > 0 ? { total_items: all.length } : {}),
  });
};

/** The fake's knob for omo's window (v5.1.83 reader.ts:36), shrunk in tests that need a turn longer than it. */
export const OMO_READ_WINDOW_ITEMS = 60;

/**
 * One transcript read of `all` as omo 5.1.83 answers it (READ_CAPABILITIES): the newest
 * FAKE_RELAY_WINDOW items (60) form the window; of those, a read answers the newest that fit its
 * budget (FAKE_RELAY_TAIL items, all by default), `truncated` with an older cursor while the
 * window has more; the cursor pages older items down to the window floor and no further. seq is
 * the item's place in the answer. With FAKE_RELAY_ITEM_IDS=1 it is the gated read: durable ids
 * and `after`, the items newer than one (unknown id refused), not bound to the window.
 */
export const readWindow = (
  env: Readonly<Record<string, string | undefined>>,
  thread: string,
  all: readonly Json[],
  options: { readonly after?: string; readonly cursor?: string },
): Reply => {
  const ids = env["FAKE_RELAY_ITEM_IDS"] === "1";
  const idOf = (at: number): string => `entry-${at + 1}:0`;
  const page = Number(env["FAKE_RELAY_TAIL"] ?? "0");
  const answer = (from: number, end: number, extra: Json): Reply =>
    ok({
      ...fixture("read"),
      thread,
      items: all.slice(from, end).map((item, at) => {
        const { seq: _seq, ...rest } = item;
        return { ...rest, seq: at + 1, ...(ids ? { id: idOf(from + at) } : {}) };
      }),
      source: "live",
      ...extra,
    });
  if (options.after !== undefined) {
    if (!ids) return refusal("Unknown option: after.", "invalid_arguments");
    const at = all.findIndex((_, index) => idOf(index) === options.after);
    if (at === -1) return refusal(`No item ${options.after}.`, "not_found");
    return answer(at + 1, all.length, { truncated: false });
  }
  const window = Number(env["FAKE_RELAY_WINDOW"] ?? String(OMO_READ_WINDOW_ITEMS));
  let floor = Math.max(0, all.length - window);
  let end = all.length;
  if (options.cursor !== undefined) {
    const parsed = /^older:(\d+):(\d+)$/.exec(options.cursor);
    if (parsed === null) return refusal(`Stale cursor ${options.cursor}.`, "cursor_stale");
    end = Number(parsed[1]);
    floor = Number(parsed[2]);
  }
  const from = page > 0 ? Math.max(floor, end - page) : floor;
  const truncated = from > floor;
  return answer(from, end, {
    truncated,
    ...(truncated ? { next_cursor: `older:${from}:${floor}` } : {}),
  });
};

/** FAKE_RELAY_HOLD_READ=<file>: a read creates <file>.held and answers once <file> exists. */
export const holdRead = (env: Readonly<Record<string, string | undefined>>): Promise<void> => {
  const release = env["FAKE_RELAY_HOLD_READ"];
  if (release === undefined || existsSync(release)) return Promise.resolve();
  writeFileSync(heldFile(release), String(process.pid));
  return waitFor([dirname(release)], () => existsSync(release));
};
