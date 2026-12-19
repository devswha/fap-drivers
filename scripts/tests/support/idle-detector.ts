import { mock } from "bun:test";
import { Database } from "bun:sqlite";
import { AsyncLocalStorage } from "node:async_hooks";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative } from "node:path";
import type { Settings } from "../../src/core/env-secrets/env.ts";
import * as follow from "../../src/core/calls/follow.ts";
import * as keys from "../../src/core/receipts/idempotency.ts";
import * as linkFollow from "../../src/link/follow.ts";
import { Refusal } from "../../src/core/primitives/result.ts";
import { locate } from "../../src/core/thread-store/target.ts";
import * as ledger from "../../src/core/process/writer-ledger.ts";
import * as streams from "../../src/device/events.ts";

// The post-idle detector. Contract (sisyphuslabs/omo-harness-skill#16): once `idle` was answered for a thread, no call that was
// already under way writes anything of that thread again; only a call that registered as a writer
// after that answer may. It is checked at every filesystem mutation the enrolment audit sees.
//
// - An idle answer (pollThread, followEvents, deviceEvents) is recorded in `<WRITE_AUDIT>.idle`
//   with the state's writer-ledger epoch total at that moment, for the local thread it names, or
//   for the caller's side (`caller`) when it follows a device thread.
// - Every lease a process enrols (writer-ledger `enrol`, whichever helper calls it) is stamped
//   with the epoch total right after its enrolment, and counts until it leaves.
// - A mutation is attributed to scopes: a thread's own folder to that thread; a key entry
//   (idempotency/, unindexed-receipts/) to the thread its `remember` names, else to every thread
//   the process holds a lease on; caller-side records (forwarded-keys/, remotes/, lineage/, a
//   forwarded key's repair record) to `caller`.
// - Every state folder an idle was recorded for is judged (each SDK state of a process, not only
//   FAP_DRIVERS_STATE).
// - It is a violation, logged as `AFTER-IDLE`, when a scope has an idle answer and this process
//   holds no lease on that scope (the thread's folder, or the caller lease) enrolled after it: a
//   write after its lease left, or under another thread's lease, is caught either way.
//
// Scope: every Bun child of a test process that enables it (rig option `detect`): writer-call
// processes, SDK children and the runners they start, all judging every mutation; in the test
// process itself only mutations made with product code on the stack (an in-process SDK call), so
// fixtures and teardown are never judged. Not covered: processes that are not Bun children of an
// auditing process (a device's processes reached through the ssh/hc stand-ins, harness fakes),
// writes the enrolment audit does not see (see enrolment.ts), and the ledger itself.

type Idle = { readonly state: string; readonly scope: string; readonly epoch: number };

const env = (name: string) => process.env[name] ?? "";
const held = new Map<string, { readonly dir: string; readonly stamp: number }>();
const keyThread = new AsyncLocalStorage<string>();
const SRC = join(import.meta.dir, "..", "..", "src");

// Read as the ledger's own readers read it (src/core/process/writer-ledger.ts): a commit in another
// process holds the database for a moment, and a read without a busy timeout fails at once
// (SQLITE_BUSY) instead of waiting it out.
const total = (state: string): number => {
  const path = join(state, "writers.sqlite");
  if (!existsSync(path)) return 0;
  const db = new Database(path, { readonly: true });
  try {
    db.exec("PRAGMA busy_timeout=10000");
    if (!db.query("SELECT 1 FROM sqlite_master WHERE name='epochs'").get()) return 0;
    return (
      db.query<{ t: number }, []>("SELECT coalesce(sum(seq),0) AS t FROM epochs").get()?.t ?? 0
    );
  } finally {
    db.close();
  }
};

const enrol = ledger.enrol;
void mock.module("../../src/core/process/writer-ledger.ts", () => ({
  ...ledger,
  enrol: (...args: Parameters<typeof enrol>) => {
    const [dir, token] = args;
    const lease = enrol(...args);
    if (!env("WRITE_AUDIT")) return lease;
    // enrol either answers a lease or leaves none: a stamp that fails gives the lease back first,
    // or its row would name this live process as a writer no one can release.
    let stamp: number;
    try {
      stamp = total(dirname(dirname(dir)));
    } catch (error) {
      lease.leave();
      throw error;
    }
    held.set(token, { dir, stamp });
    const leave = () => {
      try {
        lease.leave();
      } finally {
        held.delete(token);
      }
    };
    return { ...lease, leave };
  },
}));

const remember = keys.remember;
void mock.module("../../src/core/receipts/idempotency.ts", () => ({
  ...keys,
  remember: (...args: Parameters<typeof remember>) =>
    keyThread.run(args[2].thread, () => remember(...args)),
}));

const recordIdle = async (settings: Settings, address: string | undefined, all?: boolean) => {
  const log = env("WRITE_AUDIT");
  if (!log) return;
  const epoch = total(settings.stateDir);
  let scope = "caller";
  if (address !== undefined) {
    try {
      scope = (await locate(settings, address, all)).record.thread;
    } catch (error) {
      if (!(error instanceof Refusal)) throw error;
    }
  }
  const idle: Idle = { state: settings.stateDir, scope, epoch };
  appendFileSync(`${log}.idle`, `${JSON.stringify(idle)}\n`);
};

const pollThread = follow.pollThread;
const followEvents = linkFollow.followEvents;
const deviceEvents = streams.deviceEvents;
void mock.module("../../src/core/calls/follow.ts", () => ({
  ...follow,
  pollThread: async (...args: Parameters<typeof pollThread>) => {
    const poll = await pollThread(...args);
    if (poll.events.some((event) => event.kind === "idle"))
      await recordIdle(args[0], args[1].thread, args[1].all_scope);
    return poll;
  },
}));
void mock.module("../../src/link/follow.ts", () => ({
  ...linkFollow,
  followEvents: async function* (...args: Parameters<typeof followEvents>) {
    for await (const event of followEvents(...args)) {
      if (event.kind === "idle") await recordIdle(args[0], args[1].thread, args[1].all_scope);
      yield event;
    }
  },
}));
void mock.module("../../src/device/events.ts", () => ({
  ...streams,
  deviceEvents: async function* (...args: Parameters<typeof deviceEvents>) {
    for await (const event of deviceEvents(...args)) {
      if (event.kind === "idle") await recordIdle(args[0], undefined);
      yield event;
    }
  },
}));

const idles = (log: string): Idle[] =>
  existsSync(`${log}.idle`)
    ? readFileSync(`${log}.idle`, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line): Idle => JSON.parse(line))
    : [];

const CALLER = new Set(["forwarded-keys", "remotes", "lineage"]);
const leasedThreads = (state: string) =>
  [...held.values()]
    .filter(({ dir }) => dirname(dir) === join(state, "threads"))
    .map(({ dir }) => relative(join(state, "threads"), dir));

const scopesOf = (state: string, local: string): string[] => {
  const [area = "", entry = ""] = local.split("/");
  if (area === "threads") return entry ? [entry] : [];
  if (CALLER.has(area) || (area === "unindexed-receipts" && entry.startsWith("forward-")))
    return ["caller"];
  if (area !== "idempotency" && area !== "unindexed-receipts") return [];
  const named = keyThread.getStore();
  return named === undefined ? leasedThreads(state) : [named];
};

const leaseOf = (state: string, scope: string) =>
  scope === "caller" ? join(state, "admission", "caller") : join(state, "threads", scope);

/**
 * Judges one mutation of `path`, under whichever state folder an idle was recorded for (every SDK
 * state of the process, not only FAP_DRIVERS_STATE); logs `AFTER-IDLE` on a violation.
 */
export const judgeAfterIdle = (op: string, path: string): void => {
  const log = env("WRITE_AUDIT");
  if (!log) return;
  const recorded = idles(log);
  if (recorded.length === 0) return;
  if (env("AUDIT_CHILD") !== "1" && !(new Error().stack ?? "").includes(SRC)) return;
  for (const state of new Set(recorded.map((idle) => idle.state))) {
    const local = relative(state, path);
    if (local === "" || local.startsWith("..") || isAbsolute(local)) continue;
    judgeIn(op, state, local, recorded, log);
  }
};

const judgeIn = (op: string, state: string, local: string, recorded: Idle[], log: string) => {
  const scopes = scopesOf(state, local);
  for (const idle of recorded) {
    if (idle.state !== state || !scopes.includes(idle.scope)) continue;
    const dir = leaseOf(state, idle.scope);
    const stamps = [...held.values()].filter((lease) => lease.dir === dir).map((l) => l.stamp);
    if (stamps.some((stamp) => stamp > idle.epoch)) continue;
    const lease = stamps.length === 0 ? "none" : stamps.join(",");
    const line = `AFTER-IDLE ${process.pid} ${op} ${local} idle=${idle.scope}@${idle.epoch} lease=${lease}`;
    appendFileSync(log, `${line}\n`);
    return;
  }
};

/** The leases this process holds now, whichever helper enrolled them. */
export const heldLeases = (): { readonly dir: string; readonly token: string }[] =>
  [...held].map(([token, lease]) => ({ dir: lease.dir, token }));

/** The violations logged so far in `log`. */
export const afterIdle = (log: string): string[] =>
  existsSync(log)
    ? readFileSync(log, "utf8")
        .split("\n")
        .filter((line) => line.startsWith("AFTER-IDLE"))
    : [];
