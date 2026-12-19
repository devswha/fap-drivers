import type { Env, Usable } from "../../driver-kit/contract.ts";
import {
  dropGrant,
  grantFile,
  readGrant,
  revokeGrant,
  signIn,
  SignInRefused,
  writeGrant,
  type Grant,
  type Run,
} from "./auth.ts";
import { openSession, Unauthorized, Unreachable, type Session, type Wire } from "./mcp.ts";
import { MIN_VERSION, recentEnough, runningServer, type Alive, type Running } from "./server.ts";
import { hostSetting } from "../../core/primitives/host-names.ts";
import { stateFolder } from "../../core/env-secrets/folders.ts";

// A signed-in session with the T3 Code server of this machine: found, checked for its version,
// signed in from the stored grant (or afresh, once, when the server answers 401).

/** Everything outside this process the driver reaches: network, time, the `t3` command, pids. */
export type Seams = Wire & { readonly run: Run; readonly alive: Alive };

export type Where = {
  /** The `t3` command, for the sign-in. */
  readonly t3: string;
  readonly env: Env;
  readonly home: string;
  /** The harness's state folder, which holds the grant. */
  readonly stateDir: string;
};

/** Why no session can be had, in the words usable() answers. */
export class Unavailable extends Error {
  readonly reason: "no_running_server" | "sign_in_refused" | "t3_too_old";
  readonly next_action: string;
  constructor(reason: Unavailable["reason"], message: string, next_action: string) {
    super(message);
    this.name = "Unavailable";
    this.reason = reason;
    this.next_action = next_action;
  }
}

export type Connected = {
  readonly session: Session;
  readonly server: Running;
  readonly grant: Grant;
};

/** The state folder the core uses when the caller named none (core/env-secrets/env.ts). */
export const stateDirOf = (env: Env, home: string): string =>
  hostSetting(env, "FAP_DRIVERS_STATE") ?? stateFolder(home);

export const findServer = (where: Pick<Where, "env" | "home">, alive: Alive): Running => {
  const server = runningServer(where.env, where.home, alive);
  if (server === undefined) {
    throw new Unavailable(
      "no_running_server",
      "No T3 Code server runs on this machine.",
      "Start T3 Code (the desktop app or `t3 serve`) on this machine, then call again.",
    );
  }
  if (!recentEnough(server.version)) {
    throw new Unavailable(
      "t3_too_old",
      `T3 Code ${server.version ?? "?"} is older than ${MIN_VERSION}.`,
      `Update T3 Code to ${MIN_VERSION} or later (\`t3 update\`), then call again.`,
    );
  }
  return server;
};

const fresh = async (seams: Seams, where: Where, server: Running, file: string): Promise<Grant> => {
  try {
    const grant = await signIn(seams, seams.run, {
      t3: where.t3,
      env: where.env,
      origin: server.origin,
    });
    writeGrant(file, grant);
    return grant;
  } catch (error) {
    if (!(error instanceof SignInRefused || error instanceof Unauthorized)) throw error;
    throw new Unavailable(
      "sign_in_refused",
      `T3 Code refused the sign-in: ${error.message}`,
      "Run `t3 auth session issue --json` once as this machine's owner to check that sign-in works, then call again.",
    );
  }
};

const reopen = async (
  seams: Seams,
  where: Where,
  server: Running,
  file: string,
): Promise<{ readonly session: Session; readonly grant: Grant }> => {
  dropGrant(file);
  const grant = await fresh(seams, where, server, file);
  return { session: await openSession(seams, server.origin, grant.token), grant };
};

/**
 * A session whose calls survive one 401: the grant is dropped, a new one signed in, and the call
 * sent again on the new session. A second 401 is the server's answer.
 */
export const connect = async (seams: Seams, where: Where): Promise<Connected> => {
  const server = findServer(where, seams.alive);
  const file = grantFile(where.stateDir, server.origin);
  let grant = readGrant(file) ?? (await fresh(seams, where, server, file));
  let session: Session;
  try {
    session = await openSession(seams, server.origin, grant.token);
  } catch (error) {
    if (!(error instanceof Unauthorized)) throw error;
    ({ session, grant } = await reopen(seams, where, server, file));
  }
  let current = session;
  const wrapped: Session = {
    version: session.version,
    call: async (tool, args, ms) => {
      try {
        return await current.call(tool, args, ms);
      } catch (error) {
        if (!(error instanceof Unauthorized)) throw error;
        const again = await reopen(seams, where, server, file);
        current = again.session;
        grant = again.grant;
        return current.call(tool, args, ms);
      }
    },
  };
  return { session: wrapped, server, grant };
};

/** usable() for the surface: a session can be had, or why not. */
export const usableHere = async (seams: Seams, where: Where): Promise<Usable> => {
  try {
    await connect(seams, where);
    return { ok: true };
  } catch (error) {
    if (error instanceof Unavailable) {
      return { ok: false, reason: error.reason, next_action: error.next_action };
    }
    if (error instanceof Unreachable) {
      return { ok: false, reason: "no_running_server", next_action: error.message };
    }
    throw error;
  }
};

/** Revokes any stored sign-in on the running T3 Code server and deletes the grant file. */
export const logoutHere = async (seams: Seams, where: Where): Promise<boolean> => {
  const server = findServer(where, seams.alive);
  const file = grantFile(where.stateDir, server.origin);
  return revokeGrant(seams, seams.run, {
    t3: where.t3,
    env: where.env,
    origin: server.origin,
    file,
  });
};
