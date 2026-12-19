import { existsSync, mkdirSync, readFileSync, rmSync, watch } from "node:fs";
import { dirname } from "node:path";
import { endGroup } from "../core/process/group-ending.ts";
import { WAIT_MS } from "./waits.ts";

/**
 * Every string may hold `{home}`, a folder of the bench's own. The server gets the bench's
 * environment (so the kit's modes reach it) plus `env`, never what a clause gives the caller.
 */
export type KitServer = {
  readonly argv: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  /** A path that exists once the server takes calls, such as its socket. */
  readonly ready: string;
  /** Client key for the trimmed contents of an atomically published ready file. */
  readonly readyEnv?: string;
};

type Served = { readonly serving: Promise<void>; readonly stop: () => Promise<void> };

// A server's `{home}` is a short folder of the bench's own under /tmp: a Unix socket path must
// stay within the 104 bytes macOS allows, which a folder under the bench's state never does.
const serverFill =
  (home: string) =>
  (text: string): string =>
    text.replaceAll("{home}", home);

// What a server's env names (where it listens) also reaches the bench's client, as a real
// caller's own settings name it; the kit's modes reach the server through the bench env.
export const serverEnv = (home: string, server: KitServer | undefined): Record<string, string> =>
  Object.fromEntries(
    Object.entries(server?.env ?? {}).map(([key, value]) => [key, serverFill(home)(value)]),
  );

export const readyValue = (home: string, server: KitServer): string => {
  const value = readFileSync(serverFill(home)(server.ready), "utf8").trim();
  if (!value || value.includes("\0")) throw new Error(`invalid ready value for ${server.readyEnv}`);
  return value;
};

const spawnServer = (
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
  const shutdown = async (): Promise<void> => {
    end(new Error("the bench closed before its server was ready"));
    await endGroup(child.pid, "SIGKILL");
    await child.exited;
  };
  // A bench can inspect facts more than once. Never signal a reaped group again.
  let stopping: Promise<void> | undefined;
  return {
    pid: child.pid,
    serving: settled.promise,
    stop: () => (stopping ??= shutdown()),
  };
};

// A server that cannot even be spawned leaves no short home behind.
export const startServer = (
  home: string,
  server: KitServer,
  env: Record<string, string>,
): Served & { readonly pid: number } => {
  try {
    return spawnServer(home, server, env);
  } catch (error) {
    rmSync(home, { recursive: true, force: true });
    throw error;
  }
};
