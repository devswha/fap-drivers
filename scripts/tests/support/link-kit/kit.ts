import { afterEach, beforeEach } from "bun:test";
import { cp } from "node:fs/promises";
import { basename, join } from "node:path";
import { connect, type Harness } from "../../../sdk.ts";
import { eventsFile } from "../../../src/core/events.ts";
import { ThreadId } from "../../../src/core/ids.ts";
import { threadPath } from "../../../src/core/store.ts";
import type { Link } from "../../../src/link/link.ts";
import { serveLink, type Answer } from "../../../src/link/serve.ts";
import { stdioLink } from "../../../src/link/stdio.ts";
import { op_list } from "../../../src/ops/index.ts";
import { quietAll, testEnv } from "../client.ts";
import {
  pairsProvider,
  pipePair,
  virtualClock,
  type PairOptions,
  type PipePair,
} from "../fault-pipe.ts";
import { makeReach, type Reach } from "../reach.ts";
import { makeRig, type Rig } from "../rig.ts";

// What every clause of the Link kit stands on: a rig, the per-call route to a far home through
// the stand-in ssh (exec), and the pipe route to a second far home served in this process (pipe),
// each pipe a fault pair on a virtual clock. The host in this process reads its settings from the
// environment as `link serve` on another machine does, so that environment names the second far
// home while a test runs and is put back after it.

export type Piped = { readonly link: Link; readonly opened: readonly PipePair[] };

export type PipeOptions = {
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
  readonly piped: (options?: PipeOptions) => Piped;
  /** A thread in `stateDir` whose events file holds `count` replies, seq 1 onward. */
  readonly stored: (stateDir: string, count: number) => Promise<string>;
};

/** A hello a host answers with: every op of this skill unless `ops` names fewer. */
export const helloBody = (ops: readonly string[] = op_list().map((op) => op.name)) => ({
  link: 1,
  ops: [...ops],
  access: "full",
  preset_ceiling: "full-access",
  host_id: "6f1d2c3b-4a5e-4f60-8a7b-9c0d1e2f3a4b",
  skill_head: "abc1234",
});

const HOST_NAMES = [
  "PATH",
  "HOME",
  "OMO_HARNESS_STATE",
  "OMO_HARNESS_WORKSPACE",
  "OMO_HARNESS_DRIVERS",
  "OMO_HARNESS_SKILL_ROOTS",
  "OMO_HARNESS_MEMORY_ROOT",
];
// What a command reached on another machine starts without (fake-reach.sh `remote`): the caller's
// session, its thread and its reach.
const CALLER_NAMES = [
  "PI_SESSION_ID",
  "PI_SESSION_FILE",
  "PI_SESSION_CWD",
  "OMO_HARNESS_TRANSPORT",
  "OMO_HARNESS_VIA",
  "OMO_HARNESS_THREAD",
  "OMO_HARNESS_MACHINE",
  "HC_TERMINAL_ID",
];

const makeKit = () => {
  const saved = new Map([...HOST_NAMES, ...CALLER_NAMES].map((name) => [name, process.env[name]]));
  for (const name of CALLER_NAMES) delete process.env[name];
  const rig = makeRig();
  const reach = makeReach(rig, "ssh");
  const clock = virtualClock();
  const far = join(rig.base, "pipe-far");
  const farState = join(far, ".local", "state", "omo-harness");
  const hostEnv: Record<string, string> = {
    ...testEnv(rig),
    HOME: far,
    OMO_HARNESS_STATE: farState,
    OMO_HARNESS_WORKSPACE: far,
  };
  for (const name of HOST_NAMES) process.env[name] = hostEnv[name];
  const there = connect({ env: hostEnv, home: far });
  const links: Link[] = [];
  const pairs: PipePair[] = [];
  const hosts: Promise<void>[] = [];
  const piped = (options: PipeOptions = {}): Piped => {
    const serve = options.host ?? ((pair) => serveLink(pair.far, clock.clock, options.answer));
    const { provider, opened } = pairsProvider(() => {
      const pair = pipePair(options.pair?.(opened.length) ?? {});
      pairs.push(pair);
      hosts.push(serve(pair));
      return pair;
    }, options.privacy ?? true);
    const client = options.client ?? reach.client();
    const link = stdioLink(client.settings, options.device ?? "piped", provider, clock.clock);
    links.push(link);
    return { link, opened };
  };
  const stored = async (stateDir: string, count: number): Promise<string> => {
    const dir = await rig.thread({ mode: "print" });
    const lines = Array.from({ length: count }, (_, at) =>
      JSON.stringify({
        kind: "assistant",
        seq: at + 1,
        turn_id: "t0001",
        at: "2026-11-28T00:00:00.000Z",
        text: `reply ${at + 1} ünïcödé ✓`,
      }),
    );
    await Bun.write(eventsFile(dir), lines.map((line) => `${line}\n`).join(""));
    const thread = ThreadId(basename(dir));
    if (stateDir !== join(rig.base, "state"))
      await cp(dir, threadPath(stateDir, thread), { recursive: true });
    return thread;
  };
  const dispose = async (): Promise<void> => {
    try {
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
  const kit: Kit = { rig, reach, clock, farState, there, piped, stored };
  return { kit, dispose };
};

/** One kit per test, torn down after it: every pipe cut, every host and runner ended. */
export const useKit = (): (() => Kit) => {
  let current: ReturnType<typeof makeKit> | undefined;
  beforeEach(() => {
    current = makeKit();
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
