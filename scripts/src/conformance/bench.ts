import {
  existsSync,
  mkdirSync,
  watch,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type { Harness } from "../connect.ts";
import { clientOf } from "../connect.ts";
import { signalGroup } from "../core/child.ts";
import { resolveSettings } from "../core/env.ts";
import { ThreadId, TurnId } from "../core/ids.ts";
import { observeWork, workPaths } from "../core/launch.ts";
import { isSameProcess, readLock } from "../core/lock.ts";
import { threadPath } from "../core/store.ts";
import { readResult, turnFiles, type TurnResult } from "../core/turns.ts";
import type { Env } from "../driver/contract.ts";
import { ClauseFailed } from "./clause.ts";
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
import { heldFile, KIT_ENV, parseFacts, replyHeldFile, type Fact, type Mode } from "./protocol.ts";

export type KitOptions = {
  /** The harness binary the clauses run, handed to the SDK as `bins[driver.id]`. */
  readonly binary: string;
  /** Each clause gets its own folder under this one. */
  readonly state_dir: string;
  /** Laid over this process's environment, e.g. `OMO_HARNESS_DRIVERS` for an external driver. */
  readonly env?: Env;
  /**
   * Merged into every thread_create of every clause. Its `device` entry is not a parameter: it
   * names the machine the kit creates on, which a relay driver needs.
   */
  readonly create?: Readonly<Record<string, unknown>>;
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
};

/**
 * Every string may hold `{home}`, a folder of the bench's own. The server gets the bench's
 * environment (so the kit's modes reach it) plus `env`, never what a clause gives the caller.
 */
export type KitServer = {
  readonly argv: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  /** A path that exists once the server takes calls, such as its socket. */
  readonly ready: string;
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
    if (pid !== undefined && (await isSameProcess(pid, started_at))) signalGroup(pid, "SIGKILL");
  }
};

// A bench always hands its client an env, which would make every client a connect({ env }) one
// and refuse each surface that attaches to a shared server. The caller the kit plays passed
// none, so the client says so; connect() itself keeps reporting what its caller did.
// The bench builds the harness's own environment (its switches and probes), which this client
// runs with as its own: nothing is handed over, so no handover rule refuses it.
export const kitClient = (
  env: Record<string, string>,
  home: string,
  bins: Record<string, string>,
) => clientOf({ ...resolveSettings({ env, handed_env: {}, home, bins }), env_given: false });

type Served = { readonly serving: Promise<void>; readonly stop: () => Promise<void> };

// A server's `{home}` is a short folder of the bench's own under /tmp: a Unix socket path must
// stay within the 104 bytes macOS allows, which a folder under the bench's state never does.
const serverFill =
  (home: string) =>
  (text: string): string =>
    text.replaceAll("{home}", home);

// What a server's env names (where it listens) also reaches the bench's client, as a real
// caller's own settings name it; the kit's modes reach the server through the bench env.
const serverEnv = (home: string, server: KitServer | undefined): Record<string, string> =>
  Object.fromEntries(
    Object.entries(server?.env ?? {}).map(([key, value]) => [key, serverFill(home)(value)]),
  );

const startServer = (
  home: string,
  server: KitServer,
  env: Record<string, string>,
): Served & { readonly pid: number } => {
  const fill = serverFill(home);
  // The ready path's folder is watched from the start, and a server makes it only once it runs.
  const ready = fill(server.ready);
  mkdirSync(dirname(ready), { recursive: true });
  // The watch is taken before the server starts, so nothing that can fail runs after the spawn
  // with the child already alive and no handle to end it.
  const watcher = watch(dirname(ready));
  let child: ReturnType<typeof Bun.spawn<"ignore", "ignore", "pipe">>;
  try {
    child = Bun.spawn(server.argv.map(fill), {
      env,
      stdin: "ignore",
      stdout: "ignore",
      stderr: "pipe",
      detached: true,
    });
  } catch (error) {
    watcher.close();
    throw error;
  }
  const stderr = new Response(child.stderr).text();
  // The bench owns the wait for the ready path: it ends when the path appears, when the server
  // exits first (failing at once with what it said), at the deadline, or at stop, whichever is
  // first, and leaves no watcher or timer behind.
  const settled = Promise.withResolvers<void>();
  const timer = setTimeout(() => {
    end(new Error(`the bench's server never created ${ready}`));
  }, WAIT_MS);
  function end(error?: Error): void {
    clearTimeout(timer);
    watcher.close();
    if (error === undefined) settled.resolve();
    else settled.reject(error);
  }
  watcher.on("change", () => {
    if (existsSync(ready)) end();
  });
  if (existsSync(ready)) end();
  void child.exited.then(async (code) => {
    if (existsSync(ready)) return;
    end(
      new Error(`the bench's server exited with ${code} before ${ready}: ${(await stderr).trim()}`),
    );
  });
  settled.promise.catch(() => undefined);
  return {
    pid: child.pid,
    serving: settled.promise,
    stop: async () => {
      end(new Error("the bench closed before its server was ready"));
      signalGroup(child.pid, "SIGKILL");
      await child.exited;
    },
  };
};

// A server that cannot even be spawned leaves no short home behind.
const startOrClean = <T>(home: string, start: () => T): T => {
  try {
    return start();
  } catch (error) {
    rmSync(home, { recursive: true, force: true });
    throw error;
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
    OMO_HARNESS_STATE: stateDir,
    OMO_HARNESS_WORKSPACE: root,
    OMO_HARNESS_SKILL_ROOTS: join(root, "skills"),
    OMO_HARNESS_MEMORY_ROOT: join(root, "memory"),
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
  const client = kitClient(env, home, { [harness]: options.binary });
  const served =
    server === undefined || serverHome === undefined
      ? undefined
      : startOrClean(serverHome, () =>
          startServer(serverHome, server, present({ ...kitEnv, ...located })),
        );
  const dir = (thread: string): string => threadPath(stateDir, ThreadId(thread));
  const facts = (): Fact[] => (existsSync(record) ? parseFacts(readFileSync(record, "utf8")) : []);
  const release = (): void => {
    writeFileSync(hold, "");
  };
  const wait_ms = options.wait_ms ?? WAIT_MS;
  const idle = (thread: string): Promise<boolean> =>
    until(
      async () => !(await observeWork(client.settings, dir(thread))).active,
      workPaths(dir(thread)),
      wait_ms,
    );
  return {
    client,
    create: {
      ...options.create,
      ...(options.surface === undefined ? {} : { surface: options.surface }),
    },
    serving: served?.serving ?? Promise.resolve(),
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
        if (await isSameProcess(fact.pid, fact.started_at)) signalGroup(fact.pid, "SIGKILL");
      }
      await served?.stop();
      if (serverHome !== undefined) rmSync(serverHome, { recursive: true, force: true });
      return left.length === 0 ? undefined : `left harness processes running: ${left.join(", ")}`;
    },
  };
};
