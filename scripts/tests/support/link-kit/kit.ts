import { afterEach, beforeEach } from "bun:test";
import { cp } from "node:fs/promises";
import { basename, join } from "node:path";
import { connect, type Harness, type PipeProvider } from "../../../sdk.ts";
import { eventsFile } from "../../../src/core/events/events.ts";
import { ThreadId } from "../../../src/core/primitives/ids.ts";
import { threadPath } from "../../../src/core/thread-store/store.ts";
import { linkTo, type Link } from "../../../src/link/link.ts";
import { closeLinks } from "../../../src/link/select.ts";
import { serveLink, type Answer } from "../../../src/link/serve.ts";
import { stdioLink } from "../../../src/link/stdio.ts";
import { op_list } from "../../../src/ops/index.ts";
import { quietAll, testEnv } from "../client.ts";
import { pairsProvider, pipePair, type PairOptions, type PipePair } from "../fault-pipe.ts";
import { virtualClock } from "../virtual-clock.ts";
import { CHOOSING, makeReach, type Reach } from "../reach.ts";
import { makeRig, type Rig } from "../rig.ts";

// What every clause of the Link kit stands on: a rig, the per-call route to a far home through
// the stand-in ssh (exec), and the pipe route to a second far home served in this process (pipe),
// each pipe a fault pair on a virtual clock. The host in this process reads its settings from the
// environment as `link serve` on another machine does, so that environment names the second far
// home while a test runs and is put back after it.

/** In this process (local), one command per call (exec), or one pipe for every call (pipe). */
export type Route = "local" | "exec" | "pipe";

/** Where a clause runs on more than one route, the routes it runs on; local is the reference. */
export const ROUTES: readonly Route[] = ["local", "exec", "pipe"];

/**
 * The two links over the pipe route a clause may run on: one opened over the provider directly
 * (`pipe`), and the one route selection hands out for a provider passed to connect({ pipes })
 * (`selected`), both on the kit's virtual clock.
 */
export const PIPE_LINKS = ["pipe", "selected"] as const;
type PipeLink = (typeof PIPE_LINKS)[number];

export type KitOptions = {
  /**
   * The provider a caller passes to connect({ pipes }) for a pipe route's device, given the fault
   * provider the kit made for it: that provider itself, unless a test hands it on another way.
   */
  readonly provider?: (made: PipeProvider, device: string) => PipeProvider;
};

type Piped = { readonly link: Link; readonly opened: readonly PipePair[] };
type Passing = {
  readonly client: Harness;
  /** Another client made with the same options: the same caller, so the same route and pipe. */
  readonly again: () => Harness;
  readonly opened: readonly PipePair[];
};

type PipeOptions = {
  /** The fault pair of each open, counted from 0. */
  readonly pair?: (open: number) => PairOptions;
  /** The far end of each pipe: this SDK's own server, unless a test answers by hand. */
  readonly host?: (pair: PipePair) => Promise<void>;
  readonly answer?: Answer;
  readonly privacy?: boolean;
  readonly client?: Harness;
  readonly device?: string;
};

export type Kit = {
  readonly rig: Rig;
  readonly reach: Reach;
  readonly clock: ReturnType<typeof virtualClock>;
  /** The state folder the pipe route's host serves. */
  readonly farState: string;
  /** A client over that state folder, as the host's own machine has. */
  readonly there: Harness;
  /**
   * The pipe route's link to a device, opened over its provider as route selection opens a
   * passed provider's pipe (link/line.ts), on the kit's virtual clock.
   */
  readonly piped: (options?: PipeOptions) => Piped;
  /**
   * A client that passes the pipe route's provider to connect({ pipes }): route selection opens
   * its pipes, on the system clock as for any caller, so no clause that moves time uses it.
   */
  readonly passing: (options?: PipeOptions) => Passing;
  /** The link `via` names to a device over the pipe route's provider (PIPE_LINKS). */
  readonly over: (via: PipeLink, options?: PipeOptions) => Piped;
  /** A thread in `stateDir` whose events file holds `count` replies, seq 1 onward. */
  readonly stored: (stateDir: string, count: number) => Promise<string>;
};

/** The events-file lines of assistant replies `from` to `to`, by seq, as `Kit.stored` writes them. */
export const replyLines = (from: number, to: number): string =>
  Array.from(
    { length: to - from + 1 },
    (_, at) =>
      `${JSON.stringify({
        kind: "assistant",
        seq: from + at,
        turn_id: "t0001",
        at: "2026-11-28T00:00:00.000Z",
        text: `reply ${from + at} ünïcödé ✓`,
      })}\n`,
  ).join("");

/** A hello a host answers with: every op of this skill unless `ops` names fewer. */
export const helloBody = (ops: readonly string[] = op_list().map((op) => op.name)) => ({
  link: 1,
  ops: [...ops],
  access: "full",
  preset_ceiling: "full-access",
  secrets: true,
  host_id: "6f1d2c3b-4a5e-4f60-8a7b-9c0d1e2f3a4b",
  skill_head: "abc1234",
});

const HOST_NAMES = [
  "PATH",
  "HOME",
  "FAP_DRIVERS_STATE",
  "FAP_DRIVERS_WORKSPACE",
  "FAP_DRIVERS_PATH",
  "FAP_DRIVERS_SKILL_ROOTS",
  "FAP_DRIVERS_MEMORY_ROOT",
];
// What a command reached on another machine starts without (fake-reach.sh `remote`): the caller's
// session, its thread and its reach.
const CALLER_NAMES = [
  "PI_SESSION_ID",
  "PI_SESSION_FILE",
  "PI_SESSION_CWD",
  "FAP_DRIVERS_TRANSPORT",
  "FAP_DRIVERS_VIA",
  "FAP_DRIVERS_THREAD",
  "FAP_DRIVERS_MACHINE",
  "HC_TERMINAL_ID",
];

const makeKit = ({ provider: handOn }: KitOptions) => {
  const saved = new Map([...HOST_NAMES, ...CALLER_NAMES].map((name) => [name, process.env[name]]));
  for (const name of CALLER_NAMES) delete process.env[name];
  const rig = makeRig();
  const reach = makeReach(rig, "ssh");
  const clock = virtualClock();
  const far = join(rig.base, "pipe-far");
  const farState = join(far, ".local", "state", "fap-drivers");
  const hostEnv: Record<string, string> = {
    ...testEnv(rig),
    HOME: far,
    FAP_DRIVERS_STATE: farState,
    FAP_DRIVERS_WORKSPACE: far,
  };
  for (const name of HOST_NAMES) process.env[name] = hostEnv[name];
  const there = connect({ env: hostEnv, home: far });
  const links: Link[] = [];
  const pairs: PipePair[] = [];
  const hosts: Promise<void>[] = [];
  const provided = (options: PipeOptions) => {
    const serve =
      options.host ?? ((pair: PipePair) => serveLink(pair.far, clock.clock, options.answer));
    const { provider, opened } = pairsProvider(() => {
      const pair = pipePair(options.pair?.(opened.length) ?? {});
      pairs.push(pair);
      hosts.push(serve(pair));
      return pair;
    }, options.privacy ?? true);
    const device = options.device ?? "piped";
    return { handed: handOn?.(provider, device) ?? provider, opened, device };
  };
  const piped = (options: PipeOptions = {}): Piped => {
    const { handed, opened, device } = provided(options);
    const client = options.client ?? reach.client();
    const link = stdioLink(client.settings, device, handed, clock.clock);
    links.push(link);
    return { link, opened };
  };
  const passing = (options: PipeOptions = {}): Passing => {
    const { handed, opened } = provided(options);
    // The rig pins the per-call route; a caller that passes pipes chooses its route as it would.
    const caller = { env: { ...reach.env, ...CHOOSING }, home: rig.base, pipes: [handed] };
    return { client: connect(caller), again: () => connect(caller), opened };
  };
  const over = (via: PipeLink, options: PipeOptions = {}): Piped => {
    if (via === "pipe") return piped(options);
    const { client, opened } = passing(options);
    const link = linkTo(client.settings, options.device ?? "piped", { clock: clock.clock });
    links.push(link);
    return { link, opened };
  };
  const stored = async (stateDir: string, count: number): Promise<string> => {
    const dir = await rig.thread({ mode: "print" });
    await Bun.write(eventsFile(dir), replyLines(1, count));
    const thread = ThreadId(basename(dir));
    if (stateDir !== join(rig.base, "state"))
      await cp(dir, threadPath(stateDir, thread), { recursive: true });
    return thread;
  };
  const dispose = async (): Promise<void> => {
    try {
      await closeLinks();
      await Promise.all(links.map((link) => link.close()));
      for (const pair of pairs) pair.cut();
      await Promise.all(hosts);
      rig.release();
      await quietAll(there);
      await quietAll(reach.there);
    } finally {
      for (const [name, value] of saved) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      rig.dispose();
    }
  };
  const kit: Kit = { rig, reach, clock, farState, there, piped, passing, over, stored };
  return { kit, dispose };
};

/** One kit per test, torn down after it: every pipe cut, every host and runner ended. */
export const useKit = (options: KitOptions = {}): (() => Kit) => {
  let current: ReturnType<typeof makeKit> | undefined;
  beforeEach(() => {
    current = makeKit(options);
  });
  afterEach(async () => {
    const ending = current;
    current = undefined;
    await ending?.dispose();
  });
  return () => {
    if (current === undefined) throw new Error("the Link kit is used outside a test");
    return current.kit;
  };
};
