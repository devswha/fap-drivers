import { mock } from "bun:test";
import { AsyncLocalStorage } from "node:async_hooks";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { userInfo } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { configPair, statePair } from "../../src/core/env-secrets/folders.ts";
import { fileURLToPath } from "node:url";
import * as writers from "../../src/core/process/writers.ts";
import { holders } from "../../src/core/process/writer-ledger.ts";
import * as lineage from "../../src/core/subagents/lineage.ts";
import { wrapFs } from "./audit-fs.ts";
import { wrapBun } from "./audit-bun.ts";
import { wrapChildProcess } from "./audit-child.ts";
import { heldLeases, judgeAfterIdle } from "./idle-detector.ts";

// The enrolment audit: every write under the state folder is logged to WRITE_AUDIT as `in`
// (made inside a live writer scope of the thread, key, pointer or alias it touches) or `OUT`.
//
// Covered surface, in each process that loads this file:
// - node:fs and node:fs/promises, sync, callback and promise forms: every mutator (write,
//   append, open for writing, mkdir, rm, rename at both ends, copy/link/symlink destinations,
//   truncate, chmod/chown/utimes, fsync), FileHandle methods and write streams, bound to the
//   path they were opened with, so a handle used after its scope ended is `OUT`.
// - Bun.write, Bun.file(...).write/delete/unlink/writer() and its FileSink.
// - Output targets handed to a child: every stdio slot past stdin of Bun.spawn, Bun.spawnSync
//   and node:child_process spawn, spawnSync, execSync, execFileSync and fork, when it is a file:
//   an fd opened here, a Bun.file, or an fs write stream (known by the stream object, whether or
//   not it has opened yet). Each is judged at the hand-over, in the caller's scope; exec and
//   execFile always pipe. Controls: tests/support/audit-control.ts.
// - Bun children of an auditing process run with this preload and their own empty scope.
// Not covered: what a non-Bun child writes by name (its cwd, a shell `>` redirection inside
// `sh -c`), and bun:sqlite (the writer ledger itself, which lives outside the thread folders).
//
// The post-idle detector (idle-detector.ts) judges the same mutations; its header says what it
// covers.
//
// Every test process loads it (bunfig.toml [test] preload), and it records only where WRITE_AUDIT
// and FAP_DRIVERS_STATE name the log and the state folder: a test enables it per process. It is
// not enforced over every test because fixtures write thread state directly on purpose (a rig's
// thread.json and queued turns, files removed or corrupted to inject a fault), and one test
// process holds many state folders, so a suite-wide rule would judge the fixtures, not the core.
const env = (name: string) => process.env[name] ?? "";
const record = appendFileSync;
const select = writers.selecting;
const bootstrap = new AsyncLocalStorage<boolean>();
void mock.module("../../src/core/process/writers.ts", () => ({
  ...writers,
  selecting: <T>(root: string, run: () => Promise<T>, creating = false) =>
    bootstrap.run(creating, () => select(root, () => bootstrap.exit(run), creating)),
}));
const alias = lineage.recordAlias;
const sessionAlias = lineage.recordSessionAlias;
const aliases = new AsyncLocalStorage<{ id: string; thread: string }>();
void mock.module("../../src/core/subagents/lineage.ts", () => ({
  ...lineage,
  recordAlias: (...args: Parameters<typeof alias>) =>
    aliases.run({ id: args[1], thread: basename(args[2].node) }, () => alias(...args)),
  recordSessionAlias: (...args: Parameters<typeof sessionAlias>) =>
    aliases.run({ id: args[1], thread: basename(args[0]) }, () => sessionAlias(...args)),
}));
// Caller-side coordination (a pointer's lock, a device key's claim and lock) belongs to the caller
// lease every caller-side change holds (device/caller-writers.ts); a pointer's own lock also to
// that pointer's scope.
const callerRecord = (dir: string, area: string, file: string | undefined, entry = "") => {
  const state = env("FAP_DRIVERS_STATE");
  if (area !== "remotes" || (file !== "locks" && file !== "keys")) return undefined;
  if (dir === join(state, "admission", "caller")) return true;
  return file === "locks" && dir === join(state, "remotes", entry);
};
const matches = (dir: string, area: string, file: string | undefined, entry?: string): boolean => {
  const state = env("FAP_DRIVERS_STATE");
  const caller = callerRecord(dir, area, file, entry);
  if (caller !== undefined) return caller;
  const root = join(state, area);
  if (area === "lineage") {
    const target = aliases.getStore();
    if (!target || (file && file !== `${target.id}.json` && !file.startsWith(`${target.id}.json.`)))
      return false;
    if (dir === join(state, "threads", target.thread)) return true;
    if (dirname(dir) !== join(state, "remotes")) return false;
    const ptr: unknown = JSON.parse(readFileSync(`${dir}.json`, "utf8"));
    return (
      typeof ptr === "object" && ptr !== null && "thread" in ptr && ptr.thread === target.thread
    );
  }
  if (dirname(dir) !== root) return false;
  if (!file) return true;
  // A pointer's record and the caller's learned link record are one dir per named thing, with
  // the `.json` public name beside it (a draft or a rename of that name matches the same way).
  if (area === "remotes" || area === "links") return basename(dir) === file.split(".json")[0];
  if (area === "idempotency") return file === basename(dir) || file.startsWith(`${basename(dir)}.`);
  return basename(dir) === file;
};
const audit = (op: string, arg: unknown) => {
  const log = env("WRITE_AUDIT");
  const state = env("FAP_DRIVERS_STATE");
  if (!log || !state) return;
  const path =
    arg instanceof URL ? fileURLToPath(arg) : Buffer.isBuffer(arg) ? arg.toString() : arg;
  if (typeof path !== "string") return;
  judgeAfterIdle(op, path);
  const local = relative(state, path);
  if (local === ".." || local.startsWith("../")) return;
  // Only initial admission may create the root for the ledger. An existing-root
  // recursive mkdir is a no-op; a late unowned re-creation must still be caught.
  if (!local && op.startsWith("mkdir") && (existsSync(state) || bootstrap.getStore())) return;
  const [area = "", file, entry] = local.split("/");
  // A lease counts from its enrolment until it leaves (idle-detector.ts tracks them).
  const held = heldLeases().some(
    (s) =>
      matches(s.dir, area, file, entry) &&
      holders(s.dir).some((row) => row.pid === process.pid && row.token === s.token),
  );
  record(log, `${held ? "in" : "OUT"} ${process.pid} ${op} ${local}\n`);
};
// This account's own state and config folders, under both names. The folder move runs on the
// first call of a client on the default state folder, so a test that reached it with the real
// home would move this machine's folders: in every test process, whatever WRITE_AUDIT says, a
// move, link, creation or removal of one of them throws before it happens.
const realHome = userInfo().homedir;
const ownFolders = [statePair(realHome), configPair(realHome)].flatMap(({ now, before }) => [
  now,
  before,
]);
const RESHAPING = /^(?:rename|symlink|link|mkdir|rm|rmdir|unlink)(?:Sync)?$/;
const guarded = (op: string, arg: unknown) => {
  const path = arg instanceof URL ? fileURLToPath(arg) : arg;
  if (typeof path === "string" && RESHAPING.test(op) && ownFolders.includes(resolve(path)))
    throw new Error(
      `${op} ${path} would change this account's own folder: give the caller a scratch home.`,
    );
  audit(op, arg);
};
const pathOf = wrapFs(guarded);
wrapChildProcess(guarded, pathOf);
wrapBun((op, path) => guarded(op, pathOf(path)), import.meta.path);
