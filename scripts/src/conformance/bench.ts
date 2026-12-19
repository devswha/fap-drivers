import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { Harness } from "../connect.ts";
import { endGroup } from "../core/process/group-ending.ts";
import { ThreadId, TurnId } from "../core/primitives/ids.ts";
import { observeWork, workPaths } from "../core/turn-runner/observe-work.ts";
import { isSameProcess, readLock } from "../core/process/lock.ts";
import type { Watching } from "../core/disk/tail.ts";
import { threadPath } from "../core/thread-store/store.ts";
import { readResult, turnFiles, type TurnResult } from "../core/thread-store/turns.ts";
import type { Env } from "../driver-kit/contract.ts";
import { ClauseFailed } from "./clause.ts";
import { kitClient } from "./kit-client.ts";
import { readyValue, serverEnv, startServer, type KitServer } from "./bench-server.ts";
import {
  gone,
  holderOf,
  recoveryMark,
  relayAllowance,
  until,
  untilStalled,
  WAIT_MS,
} from "./waits.ts";

// Earlier consumers took these from the bench.
export { gone, WAIT_MS };
import {
  finishedPart,
  heldFile,
  KIT_ENV,
  parseFacts,
  replyHeldFile,
  type Fact,
  type Mode,
} from "./protocol.ts";

export type KitOptions = {
  /** The harness binary the clauses run, handed to the SDK as `bins[driver.id]`. */
  readonly binary: string;
  /** Each clause gets its own folder under this one. */
  readonly state_dir: string;
  /** Laid over this process's environment, e.g. `FAP_DRIVERS_PATH` for an external driver. */
  readonly env?: Env;
  /**
   * Merged into every thread_create of every clause. Its `device` entry is not a parameter: it
   * names the machine the kit creates on, which a relay driver needs.
   */
  readonly create?: Readonly<Record<string, unknown>>;
  /** Merged into every thread_send of every clause, as `create` is into every create. */
  readonly send?: Readonly<Record<string, unknown>>;
  /** The surface every thread is created on, by id; without it the driver's selection runs. */
  readonly surface?: string;
  /** Also runs the event clauses E01 to E27 (conformance/events.ts) after the others. */
  readonly events?: boolean;
  /** Runs only these clauses (by id); all of them when absent. A test splits a long run with it. */
  readonly clauses?: readonly string[];
  /** A server the surface attaches to, started by each bench and stopped by its close. */
  readonly server?: KitServer;
  /** How long a wait on a runner that holds a thread may last; WAIT_MS unless set. */
  readonly wait_ms?: number;
  /** Watch/clock boundary used by idle(); defaults to the real filesystem watch and clock. */
  readonly watching?: Watching;
};

export type BenchSetup = { readonly modes?: readonly Mode[]; readonly env?: Env };

/** One state folder with its own client, record file and hold switch. */
export type Bench = {
  readonly client: Harness;
  /** The caller's create parameters every thread of this bench starts with. */
  readonly create: Readonly<Record<string, unknown>>;
  /** Settles once the bench's server takes calls (at once without one); fails when it never does. */
  readonly serving: Promise<void>;
  /** The bench's own server, which no clause counts among the processes a runner started. */
  readonly server_pid?: number;
  /** The folder `{home}` names for the bench's server, removed by close. */
  readonly server_home?: string;
  readonly held: string;
  /** The file a `hold_reply` fake writes while it holds a reply. */
  readonly reply_held: string;
  readonly release: () => void;
  readonly facts: () => Fact[];
  readonly dir: (thread: string) => string;
  /**
   * Waits for a turn's result; undefined when every runner of the thread is gone without having
   * written it, which no later wait can change. Throws a ClauseFailed naming the bound when a
   * runner still holds the thread once the wait ran out.
   */
  readonly result: (thread: string, turn: string) => Promise<TurnResult | undefined>;
  /** Waits until no runner holds the thread; false when the wait ran out. */
  readonly idle: (thread: string) => Promise<boolean>;
  /** Releases the hold, lets every runner finish and names any process left running. */
  readonly close: () => Promise<string | undefined>;
};

const present = (env: Env): Record<string, string> => {
  const kept: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) if (value !== undefined) kept[key] = value;
  return kept;
};

// A runner that outlived the wait was started by this bench, so its recorded pid and its
// child's group are this bench's to end, each only while it provably is that process.
const endRunner = async (threadDir: string): Promise<void> => {
  const lock = await readLock(threadDir);
  const owned = [
    [lock?.child_pid, lock?.child_started_at],
    [lock?.pid, lock?.started_at],
  ] as const;
  for (const [pid, started_at] of owned) {
    if (pid !== undefined && (await isSameProcess(pid, started_at))) await endGroup(pid, "SIGKILL");
  }
};

export const openBench = (
  root: string,
  harness: string,
  options: KitOptions,
  setup: BenchSetup = {},
): Bench => {
  const stateDir = join(root, "state");
  const home = join(root, "home");
  for (const dir of [stateDir, home, join(root, "skills"), join(root, "memory")]) {
    mkdirSync(dir, { recursive: true });
  }
  const record = join(root, "facts.ndjson");
  const hold = join(root, "release");
  const kitEnv = {
    ...process.env,
    ...options.env,
    HOME: home,
    FAP_DRIVERS_STATE: stateDir,
    FAP_DRIVERS_WORKSPACE: root,
    FAP_DRIVERS_SKILL_ROOTS: join(root, "skills"),
    FAP_DRIVERS_MEMORY_ROOT: join(root, "memory"),
    PI_SESSION_ID: "",
    PI_SESSION_FILE: "",
    [KIT_ENV.record]: record,
    [KIT_ENV.mode]: (setup.modes ?? ["ok"]).join(","),
    [KIT_ENV.hold]: hold,
    [KIT_ENV.protocol]: join(import.meta.dir, "protocol.ts"),
  };
  const { server } = options;
  const serverHome =
    server === undefined ? undefined : mkdtempSync(join(realpathSync("/tmp"), "kit-"));
  const located = serverHome === undefined ? {} : serverEnv(serverHome, server);
  const env = present({ ...kitEnv, ...located, ...setup.env });
  const makeClient = () => kitClient(env, home, { [harness]: options.binary }, options.send);
  let client = makeClient();
  const served =
    server === undefined || serverHome === undefined
      ? undefined
      : startServer(serverHome, server, present({ ...kitEnv, ...located }));
  let bound = server?.readyEnv === undefined;
  const serving = (served?.serving ?? Promise.resolve()).then(() => {
    if (server?.readyEnv === undefined || serverHome === undefined) return;
    env[server.readyEnv] = readyValue(serverHome, server);
    client = makeClient();
    bound = true;
  });
  void serving.catch(() => undefined);
  const dir = (thread: string): string => threadPath(stateDir, ThreadId(thread));
  const facts = (): Fact[] =>
    existsSync(record) ? parseFacts(finishedPart(readFileSync(record, "utf8"))) : [];
  const release = (): void => {
    writeFileSync(hold, "");
  };
  const wait_ms = options.wait_ms ?? WAIT_MS;
  const idle = (thread: string): Promise<boolean> =>
    until(
      async () => !(await observeWork(client.settings, dir(thread))).active,
      workPaths(dir(thread)),
      wait_ms,
      options.watching,
    );
  return {
    get client() {
      if (!bound) throw new Error("await bench.serving before using a dynamic server");
      return client;
    },
    create: {
      ...options.create,
      ...(options.surface === undefined ? {} : { surface: options.surface }),
    },
    serving,
    ...(served === undefined ? {} : { server_pid: served.pid }),
    ...(serverHome === undefined ? {} : { server_home: serverHome }),
    held: heldFile(hold),
    reply_held: replyHeldFile(hold),
    release,
    facts,
    dir,
    idle,
    result: async (thread, turn) => {
      const threadDir = dir(thread);
      const id = TurnId(turn);
      const files = turnFiles(threadDir, id);
      const stall_ms = wait_ms + (await relayAllowance(threadDir, env));
      // Judged by the turn's recovery, not a total time: a runner taking it over, claiming it or
      // ending it restarts the watch; a holder that reaches none of that for stall_ms fails.
      const settled = await untilStalled(
        async () =>
          existsSync(files.result) || !(await observeWork(client.settings, threadDir)).active,
        () => recoveryMark(threadDir, id),
        [...workPaths(threadDir), files.dir],
        stall_ms,
      );
      if (existsSync(files.result)) return readResult(threadDir, id);
      if (settled) return undefined;
      throw new ClauseFailed(
        `${turn} has no result: no runner took it over, claimed or ended it for ${stall_ms} ms while one holds the thread (${await holderOf(threadDir, id)})`,
      );
    },
    close: async () => {
      try {
        release();
        const listed = await client.thread_list({
          all_scope: true,
          state: ["running", "idle", "archived"],
        });
        for (const { thread } of listed.kind === "ok" ? listed.threads : []) {
          if (!(await idle(thread))) await endRunner(dir(thread));
        }
        const left: number[] = [];
        for (const fact of facts()) {
          const counted =
            (fact.kind === "launch" && fact.in_process !== true) || fact.kind === "probe";
          if (!counted || fact.pid === served?.pid || (await gone(fact.pid))) continue;
          left.push(fact.pid);
          if (await isSameProcess(fact.pid, fact.started_at)) await endGroup(fact.pid, "SIGKILL");
        }
        return left.length === 0 ? undefined : `left harness processes running: ${left.join(", ")}`;
      } finally {
        try {
          await served?.stop();
        } finally {
          if (serverHome !== undefined) rmSync(serverHome, { recursive: true, force: true });
        }
      }
    },
  };
};
