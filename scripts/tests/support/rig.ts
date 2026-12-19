import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Level } from "../../src/driver/capabilities.ts";
import { KIT_ENV, startOf } from "../../src/conformance/protocol.ts";
import { contextFile } from "../../src/core/context.ts";
import { isRecord, type Json } from "../../src/core/files.ts";
import { ThreadId } from "../../src/core/ids.ts";
import { isAlive } from "../../src/core/lock.ts";
import { threadPath } from "../../src/core/store.ts";
import { openTurn, type TurnRequest } from "../../src/core/turns.ts";
import { endProcess, endRunners } from "./rig-runners.ts";

const ECHO_DRIVER = join(import.meta.dir, "echo-driver.ts");
const SWITCHES = [
  KIT_ENV.record,
  KIT_ENV.mode,
  KIT_ENV.hold,
  "FAKE_ECHO_STUBBORN",
  "FAKE_ECHO_HELPER",
];
const KINDS = ["launch", "stdin", "spawned"] as const;

export type Mode = "print" | "rpc" | "rpc-queried";

// The echo driver export and its id for each mode; print is the echo file's own `driver`.
const RPC_EXPORTS = {
  rpc: ["driverRpc", "echo-rpc"],
  "rpc-queried": ["driverRpcQueried", "echo-rpc-queried"],
} as const;

export type FakeLine = {
  readonly pid: number;
  /** `spawned`: a process fake-echo started in its own group; `pid` is that process. */
  readonly kind: (typeof KINDS)[number];
  readonly argv: readonly string[];
  readonly text: string;
  /** On `launch` and `spawned` lines: the process start time, the evidence it is ours. */
  readonly started_at?: string;
};

export type ThreadSetup = {
  readonly mode: Mode;
  readonly model?: string;
  readonly reasoning?: Level;
  readonly context?: string;
};

export type Rig = {
  readonly base: string;
  /** The file fake-echo creates once a turn is held. */
  readonly held: string;
  readonly release: () => void;
  /** Holds every turn of the fake until `release`. */
  readonly hold: () => void;
  /** Sets one fake-echo switch for the children of this test. */
  readonly set: (name: string, value: string) => void;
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
    argv: Array.isArray(argv) ? argv.filter((arg): arg is string => typeof arg === "string") : [],
    text: typeof json["text"] === "string" ? json["text"] : "",
    ...(typeof started_at === "string" ? { started_at } : {}),
  };
};

const pinOf = async (path: string, id: string): Promise<Json> => ({
  id,
  origin: "external",
  realpath: realpathSync(path),
  sha256: new Bun.CryptoHasher("sha256").update(await Bun.file(path).arrayBuffer()).digest("hex"),
  contract_version: 1,
});

export const makeRig = (): Rig => {
  const base = mkdtempSync(join(realpathSync(tmpdir()), "omo-harness-test-"));
  const recordFile = join(base, "fake.ndjson");
  const hold = join(base, "go");
  // Every name a test sets is put back by dispose, so no switch outlives its test.
  const saved = new Map(SWITCHES.map((name) => [name, process.env[name]]));
  const set = (name: string, value: string): void => {
    if (!saved.has(name)) saved.set(name, process.env[name]);
    process.env[name] = value;
  };
  set(KIT_ENV.record, recordFile);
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
    release: () => {
      writeFileSync(hold, "");
    },
    hold: () => {
      set(KIT_ENV.mode, "hold");
      set(KIT_ENV.hold, hold);
    },
    set,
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
      const survivors: number[] = [];
      const unconfirmed: number[] = [];
      let identified = false;
      try {
        // Only a process that provably still is the one the fake recorded is killed; a pid that
        // was reused since belongs to someone else.
        // Every record of a pid that says which process it was (its launch, or a child spawned)
        // is judged against one read of its start time: one that cannot be read, or a live pid
        // recorded with no start time and confirmed by no other record, is not taken for someone
        // else's, and no later read can change what was decided. Any other line (an input it
        // read) says nothing about whoever holds the pid now.
        const byPid = new Map<number, (string | undefined)[]>();
        for (const line of fake()) {
          if (line.kind !== "launch" && line.kind !== "spawned") continue;
          byPid.set(line.pid, [...(byPid.get(line.pid) ?? []), line.started_at]);
        }
        for (const [pid, records] of byPid) {
          if (!isAlive(pid)) continue;
          const started = startOf(pid);
          if (started === undefined) unconfirmed.push(pid);
          else if (records.includes(started)) survivors.push(pid);
          else if (records.includes(undefined)) unconfirmed.push(pid);
        }
        for (const pid of survivors) if (!endProcess(pid)) unconfirmed.push(pid);
        // A runner the rig owns may still be between its release and its exit: it is ended and
        // seen to have exited before anything of the rig is removed (rig-runners.ts).
        unconfirmed.push(...endRunners(base));
        identified = true;
      } finally {
        for (const [name, value] of saved) {
          if (value === undefined) delete process.env[name];
          else process.env[name] = value;
        }
        // Removed only once every process of the rig is seen to have exited; otherwise the folder
        // stays where a process may still write, and the dispose fails.
        if (identified && unconfirmed.length === 0) rmSync(base, { recursive: true, force: true });
      }
      if (unconfirmed.length > 0)
        throw new Error(`processes not seen to exit, ${base} kept: ${unconfirmed.join(", ")}`);
      if (survivors.length > 0) throw new Error(`children still alive: ${survivors.join(", ")}`);
      if (existsSync(base)) {
        const left = readdirSync(base, { recursive: true }).map(String).slice(0, 20).join(", ");
        throw new Error(`${base} survived its removal, holding: ${left}`);
      }
    },
  };
};
