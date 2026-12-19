import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { connect, type Harness } from "../../sdk.ts";
import type { Transport } from "../../src/device/reach.ts";
import { testEnv } from "./client.ts";
import type { Rig } from "./rig.ts";

const REPOSITORY = join(import.meta.dir, "..", "..", "..");
const FAKE = join(import.meta.dir, "fake-reach.sh");

export type ReachLine = {
  readonly program: string;
  readonly kind: "call" | "poll" | "stream" | "terminal" | "roster";
  readonly pid: number;
};

export type Reach = {
  /** The other machine's home: the skill is linked there the way an install leaves it. */
  readonly far: string;
  /** What the caller's processes see: the stand-in reach first on PATH, the transport forced. */
  readonly env: Record<string, string>;
  /** A client on this machine that reaches the other one. */
  readonly client: (extra?: Record<string, string>) => Harness;
  /** A client over the other machine's own state folder, for waiting on its runners. */
  readonly there: Harness;
  /** A caller on the other machine itself, over its state folder, made with `extra` env. */
  readonly owner: (extra?: Record<string, string>) => Harness;
  /** Each start of the stand-in, in order. */
  readonly starts: () => readonly ReachLine[];
  /** Writes a stand-in program (a shell body) and returns a PATH that finds it before all else. */
  readonly program: (name: string, body: string) => string;
  /**
   * A stand-in reach whose calls run `body`, except the hello a caller asks before a device's
   * first call: the far home's own skill answers it, as the shared stand-in does (fake-reach.sh
   * `is_hello`), so the probe never reads an answer scripted for the call that follows.
   */
  readonly scripted: (name: Transport, body: string) => string;
};

const parseLine = (line: string): ReachLine | undefined => {
  const [program = "", kind, pid] = line.split(" ");
  switch (kind) {
    case "call":
    case "poll":
    case "stream":
    case "terminal":
    case "roster":
      return { program, kind, pid: Number(pid) };
    case undefined:
    default:
      return undefined;
  }
};

export const makeReach = (rig: Rig, transport: Transport): Reach => {
  const bin = join(rig.base, "reach-bin");
  const far = join(rig.base, "far");
  const log = join(rig.base, "reach.log");
  mkdirSync(bin, { recursive: true });
  mkdirSync(join(far, ".agents", "skills"), { recursive: true });
  if (!existsSync(join(bin, "hc"))) symlinkSync(FAKE, join(bin, "hc"));
  if (!existsSync(join(bin, "ssh"))) symlinkSync(FAKE, join(bin, "ssh"));
  const skill = join(far, ".agents", "skills", "omo-harness");
  if (!existsSync(skill)) symlinkSync(REPOSITORY, skill);
  const base = testEnv(rig);
  const env = {
    ...base,
    PATH: `${bin}:${base["PATH"] ?? ""}`,
    OMO_HARNESS_TRANSPORT: transport,
    FAKE_REMOTE_HOME: far,
    FAKE_REACH_LOG: log,
  };
  // The fake reach's own switches are this process's too, so a client never hands them over.
  rig.set("FAKE_REMOTE_HOME", far);
  rig.set("FAKE_REACH_LOG", log);
  const state = join(far, ".local", "state", "omo-harness");
  const program = (name: string, body: string) => {
    const dir = join(rig.base, `${name}-bin`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(dir, name), 0o755);
    return `${dir}:${env.PATH}`;
  };
  return {
    far,
    env,
    client: (extra = {}) => {
      for (const [name, value] of Object.entries(extra)) {
        if (/^(FAKE_(REACH_|REMOTE_|HC_)|HARNESS_(KIT|FAKE)_|ECHO_T_)/.test(name))
          rig.set(name, value);
      }
      return connect({ env: { ...env, ...extra }, home: rig.base });
    },
    there: connect({
      env: { ...env, HOME: far, OMO_HARNESS_STATE: state, OMO_HARNESS_WORKSPACE: far },
      home: far,
    }),
    owner: (extra = {}) =>
      connect({
        env: { ...env, HOME: far, OMO_HARNESS_STATE: state, OMO_HARNESS_WORKSPACE: far, ...extra },
        home: far,
      }),
    program,
    scripted: (name, body) =>
      program(
        name,
        `case "$*" in *" sh 'hello'" | *" sh hello") exec '${join(bin, name)}' "$@" ;; esac\n${body}`,
      ),
    starts: () =>
      existsSync(log)
        ? readFileSync(log, "utf8")
            .split("\n")
            .map(parseLine)
            .filter((line) => line !== undefined)
        : [],
  };
};
