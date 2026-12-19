import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Level } from "../../src/driver-kit/capabilities.ts";
import { KIT_ENV } from "../../src/conformance/protocol.ts";
import { contextFile } from "../../src/core/drivers/context.ts";
import { isRecord, type Json } from "../../src/core/disk/files.ts";
import { ThreadId } from "../../src/core/primitives/ids.ts";
import { threadPath } from "../../src/core/thread-store/store.ts";
import { openTurn, type TurnRequest } from "../../src/core/thread-store/turns.ts";
import { afterIdle } from "./idle-detector.ts";
import { bellSockets, endRunners } from "./rig-runners.ts";

const ECHO_DRIVER = join(import.meta.dir, "echo-driver.ts");
export const SWITCHES = [
  KIT_ENV.record,
  KIT_ENV.mode,
  KIT_ENV.hold,
  "FAKE_ECHO_STUBBORN",
  "FAKE_ECHO_HELPER",
] as const;
const KINDS = ["launch", "stdin", "spawned", "terminal"] as const;
// The rig whose value each name holds now; a rig puts back only the names it still holds.
const holders = new Map<string, symbol>();

export type Mode = "print" | "rpc" | "rpc-queried";

// The echo driver export and its id for each mode; print is the echo file's own `driver`.
const RPC_EXPORTS = {
  rpc: ["driverRpc", "echo-rpc"],
  "rpc-queried": ["driverRpcQueried", "echo-rpc-queried"],
} as const;

type FakeLine = {
  readonly pid: number;
  /** `spawned`: a process fake-echo started in its own group; `pid` is that process. */
  readonly kind: (typeof KINDS)[number];
  readonly argv: readonly string[];
  readonly text: string;
  /** On `launch` and `spawned` lines: the process start time, the evidence it is ours. */
  readonly started_at?: string;
  readonly in_process: boolean;
};

type ThreadSetup = {
  readonly mode: Mode;
  readonly model?: string;
  readonly reasoning?: Level;
  readonly context?: string;
};

export type Rig = {
  readonly base: string;
  /** The file fake-echo creates once a turn is held. */
  readonly held: string;
  readonly releaseFile: string;
  readonly release: () => void;
  /** Holds every turn of the fake until `release`. */
  readonly hold: () => void;
  /** Switches set directly on this rig without inheriting leaked globals from other tests. */
  readonly env: Readonly<Record<string, string>>;
  /** Sets one fake-echo switch for the children of this test. */
  readonly set: (name: string, value: string) => void;
  /** Synchronously restores process.env entries modified by this rig. */
  readonly restoreEnv: () => void;
  readonly thread: (setup: ThreadSetup) => Promise<string>;
  readonly queue: (threadDir: string, message: string, model?: string) => Promise<TurnRequest>;
  /** What fake-echo recorded: each launch with its argv, each stdin text. */
  readonly fake: () => FakeLine[];
  /** Fails when a process the test started is still alive or a file of the test survives. */
  readonly dispose: () => void;
};

const parseFake = (line: string): FakeLine | undefined => {
  const json: unknown = JSON.parse(line);
  if (!isRecord(json)) return undefined;
  const pid = json["pid"];
  const kind = KINDS.find((candidate) => candidate === json["kind"]);
  const argv = json["argv"];
  const started_at = json["started_at"];
  if (typeof pid !== "number" || kind === undefined) return undefined;
  return {
    pid,
    kind,
    // A fake answering inside the process that loaded it (the omo SDK stand-in) is no process of
    // its own: the pid it names is the runner's or the test's, ended as theirs.
    in_process: json["in_process"] === true,
    argv: Array.isArray(argv) ? argv.filter((arg): arg is string => typeof arg === "string") : [],
    text: typeof json["text"] === "string" ? json["text"] : "",
    // An empty start is a start that could not be read: no evidence, as if none were recorded.
    ...(typeof started_at === "string" && started_at.trim() !== "" ? { started_at } : {}),
  };
};

const pinOf = async (path: string, id: string): Promise<Json> => ({
  id,
  origin: "external",
  realpath: realpathSync(path),
  sha256: new Bun.CryptoHasher("sha256").update(await Bun.file(path).arrayBuffer()).digest("hex"),
  contract_version: 1,
});

/** `detect`: run this test under the post-idle detector (idle-detector.ts); dispose fails on it. */
export const makeRig = (options: { readonly detect?: boolean } = {}): Rig => {
  const base = mkdtempSync(join(realpathSync(tmpdir()), "omo-harness-test-"));
  const audit = join(base, "audit");
  const recordFile = join(base, "fake.ndjson");
  const terminals = `${recordFile}.terminals`;
  const retired = `${terminals}.retired`;
  mkdirSync(terminals);
  const hold = join(base, "go");
  // Every name a test sets is put back by dispose, so no switch outlives its test. The kit's own
  // switches start unset, not as found: a rig whose test's hook timed out is never disposed in
  // time, and its hold would keep this rig's fakes waiting on a release file nobody writes (sisyphuslabs/omo-harness-skill#208).
  // Only a value this rig set and that is still in place is put back: the late dispose of a timed
  // out rig, which runs during a later test, must not reset that test's switches.
  const saved = new Map<string, string | undefined>(SWITCHES.map((name) => [name, undefined]));
  const ownEnv: Record<string, string> = {};
  const self = Symbol(base);
  for (const name of SWITCHES) {
    delete process.env[name];
    holders.delete(name);
  }
  const set = (name: string, value: string): void => {
    if (!saved.has(name)) saved.set(name, process.env[name]);
    holders.set(name, self);
    ownEnv[name] = value;
    process.env[name] = value;
  };
  const restoreEnv = (): void => {
    for (const [name, value] of saved) {
      if (holders.get(name) !== self) continue;
      holders.delete(name);
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  };
  set(KIT_ENV.record, recordFile);
  if (options.detect === true) {
    set("WRITE_AUDIT", audit);
    set("FAP_DRIVERS_STATE", join(base, "state"));
  }
  const fake = (): FakeLine[] =>
    existsSync(recordFile)
      ? readFileSync(recordFile, "utf8")
          .split("\n")
          .filter((line) => line !== "")
          .map(parseFake)
          .filter((line) => line !== undefined)
      : [];
  return {
    base,
    held: `${hold}.held`,
    releaseFile: hold,
    release: () => {
      writeFileSync(hold, "");
    },
    hold: () => {
      rmSync(hold, { force: true });
      set(KIT_ENV.mode, "hold");
      set(KIT_ENV.hold, hold);
    },
    env: ownEnv,
    set,
    restoreEnv,
    thread: async (setup) => {
      const state = join(base, "state");
      const thread = ThreadId(crypto.randomUUID());
      const dir = threadPath(state, thread);
      const handover = join(dir, "handover");
      mkdirSync(handover, { recursive: true });
      if (setup.context !== undefined) writeFileSync(contextFile(dir), setup.context);
      let driverFile = ECHO_DRIVER;
      let id = "echo";
      if (setup.mode !== "print") {
        const [name, rpcId] = RPC_EXPORTS[setup.mode];
        driverFile = join(base, `${rpcId}.ts`);
        id = rpcId;
        writeFileSync(
          driverFile,
          `export { ${name} as driver } from ${JSON.stringify(ECHO_DRIVER)};\n`,
        );
      }
      const pin = await pinOf(driverFile, id);
      await Bun.write(
        join(dir, "thread.json"),
        JSON.stringify({
          thread,
          name: "echo",
          harness: pin["id"],
          driver: pin,
          cwd: base,
          workspace: base,
          model: setup.model ?? "m1",
          permission_preset: "full-access",
          add_dirs: [],
          extra_args: [],
          handover_dir: handover,
          handed_skills: 0,
          memory_dirs: [],
          created_at: "2026-11-23T00:00:00.000Z",
          updated_at: "2026-11-23T00:00:00.000Z",
          ...(setup.reasoning === undefined ? {} : { reasoning: setup.reasoning }),
        }),
      );
      return dir;
    },
    queue: (threadDir, message, model = "m1") => openTurn(threadDir, { message, model }),
    fake,
    dispose: () => {
      let unconfirmed: readonly number[] = [];
      let leaked: readonly number[] = [];
      let identified = false;
      let violations: ReturnType<typeof afterIdle> = [];
      try {
        // Close publication before taking the snapshot. An overlapping launch either published
        // in this directory or finds its PID record path gone and never execs the runner.
        if (existsSync(terminals)) renameSync(terminals, retired);
        const detached = readdirSync(retired).flatMap((name) => {
          const match = /^(\d+)\.pid$/.exec(name);
          if (match === null) return [];
          const pid = Number(match[1]);
          try {
            const started_at = readFileSync(join(retired, name), "utf8").trim();
            return [{ pid, kind: "terminal" as const, started_at }];
          } catch (cause) {
            throw new Error(`cannot read terminal record for PID ${pid}, ${base} kept`, { cause });
          }
        });
        const processes = fake().flatMap((line) =>
          line.kind === "stdin" || line.in_process
            ? []
            : [
                {
                  ...line,
                  kind: line.kind === "terminal" ? ("terminal" as const) : ("fake" as const),
                },
              ],
        );
        ({ unconfirmed, leaked } = endRunners(base, [...detached, ...processes]));
        // Judged once every process of the rig is ended, before anything of it is removed.
        violations = afterIdle(audit);
        identified = true;
      } finally {
        restoreEnv();
        // Removed only once every process of the rig is seen to have exited; otherwise the folder
        // stays where a process may still write, and the dispose fails.
        if (identified && unconfirmed.length === 0) {
          for (const socket of bellSockets(base)) rmSync(socket, { force: true });
          rmSync(base, { recursive: true, force: true });
        }
      }
      if (unconfirmed.length > 0)
        throw new Error(`processes not seen to exit, ${base} kept: ${unconfirmed.join(", ")}`);
      if (leaked.length > 0) throw new Error(`children still alive: ${leaked.join(", ")}`);
      if (violations.length > 0) throw new Error(`writes after idle:\n${violations.join("\n")}`);
      if (existsSync(base)) {
        const left = readdirSync(base, { recursive: true }).map(String).slice(0, 20).join(", ");
        throw new Error(`${base} survived its removal, holding: ${left}`);
      }
    },
  };
};
