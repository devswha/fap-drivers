import { afterEach, expect, spyOn, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startOf } from "../src/conformance/protocol.ts";
import { gone } from "../src/conformance/waits.ts";
import { processStart } from "../src/core/process/process-identity.ts";
import { armBunGate } from "./support/bun-gate.ts";
import { reached } from "./support/call-gate.ts";
import { startByPs } from "./support/ps-gate.ts";
import { KIT_ENV } from "../src/conformance/protocol.ts";
import { clientFor, testEnv, waitForHeld } from "./support/client.ts";
import { makeRig } from "./support/rig.ts";
import { endProcess } from "./support/rig-runners.ts";

// A test rig removes its folder only once no runner it owns can still write there: a runner is
// the rig's when its command line runs the SDK's runner on a thread under the rig and its start
// time is the one its lock recorded. One that is already gone when it is signalled counts as
// gone, the environment is put back and the folder removed all the same, and a process the rig
// does not own is never signalled, whatever a lock under the rig says.

const RUNNER = join(import.meta.dir, "..", "src", "core", "turn-runner", "runner.ts");
const SWITCH = "HARNESS_KIT_MODE";
const spawned: Bun.Subprocess[] = [];
const elsewhere: string[] = [];

afterEach(async () => {
  for (const child of spawned.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await child.exited;
  }
  for (const dir of elsewhere.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// A stand-in runner on `threadDir`, which, when `writes`, makes its folder again and appends to a
// file there as fast as it can, whatever fails: if it outlived the rig's removal, the folder
// would be back.
const runner = (threadDir: string, writes: boolean): Bun.Subprocess => {
  mkdirSync(threadDir, { recursive: true });
  const script = writes
    ? "const fs = require('node:fs'); const dir = process.argv.at(-1); for (;;) { try { fs.mkdirSync(dir, { recursive: true }); fs.appendFileSync(dir + '/written', 'x'); } catch {} }"
    : "setInterval(() => {}, 1 << 30);";
  const child = Bun.spawn([process.execPath, "-e", script, RUNNER, threadDir], {
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
  });
  spawned.push(child);
  return child;
};

const lock = (base: string, child: Bun.Subprocess): void => {
  const dir = join(base, "state", "threads", `t-${child.pid}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "runner.1.json"),
    JSON.stringify({ at: "now", pid: child.pid, started_at: startOf(child.pid) }),
  );
};

test("a live runner of the rig writing into it has exited before the folder is removed", async () => {
  const rig = makeRig();
  const child = runner(join(rig.base, "state", "threads", "writer"), true);
  lock(rig.base, child);

  expect(() => rig.dispose()).not.toThrow();

  expect(existsSync(rig.base)).toBe(false);
  await child.exited;
  expect(child.signalCode).toBe("SIGKILL");
});

// A runner's lock keeps its start in the core's own form (process-identity.ts): the kernel's where
// this machine has one, UTC from `ps` where it does not.
const CORE_FORMS: ReadonlyArray<
  readonly [string, RegExp, (base: string, pid: number) => Promise<string | undefined>]
> = [
  ["as this machine records it", /^(boot|utc):/, (_base, pid) => processStart(pid)],
  ["in UTC, as a machine without procfs records it", /^utc:/, startByPs],
];

test.each(CORE_FORMS)(
  "a live runner whose lock keeps its start %s is ended before the folder is removed",
  async (_form, shape, record) => {
    const rig = makeRig();
    const child = runner(join(rig.base, "state", "threads", "core-form"), false);
    const started_at = await record(rig.base, child.pid);
    expect(started_at).toMatch(shape);
    const dir = join(rig.base, "state", "threads", `t-${child.pid}`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "runner.1.json"),
      JSON.stringify({ at: "now", pid: child.pid, started_at }),
    );

    expect(() => rig.dispose()).not.toThrow();

    expect(existsSync(rig.base)).toBe(false);
    expect(await gone(child.pid)).toBe(true);
  },
);

// Every record of a pid is judged against one look at its start. A `ps` that answers truly only
// on its first look at a start, and with a start years earlier on every later one, shows whether
// the rig looked once: a second look would take its own runner for another process.
const firstLookOnly = (base: string): string => {
  const real = Bun.which("ps");
  if (real === null) throw new Error("no ps on PATH");
  const bin = join(base, "first-look-bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(
    join(bin, "ps"),
    `#!/bin/sh\ncase "$*" in *lstart*) mkdir "${base}/looked" 2>/dev/null || { echo "S Mon Jan  1 00:00:00 2024"; exit 0; } ;; esac\nexec '${real}' "$@"\n`,
  );
  chmodSync(join(bin, "ps"), 0o755);
  return bin;
};

// The same start `minutes` earlier, in the UTC form the core records without procfs.
const earlier = (recorded: string, minutes: number): string => {
  const at = new Date(`${recorded.slice("utc:".length)} UTC`).getTime() - minutes * 60_000;
  const shifted = new Date(at);
  const day = "SunMonTueWedThuFriSat".slice(shifted.getUTCDay() * 3, shifted.getUTCDay() * 3 + 3);
  const month = "JanFebMarAprMayJunJulAugSepOctNovDec".slice(
    shifted.getUTCMonth() * 3,
    shifted.getUTCMonth() * 3 + 3,
  );
  const two = (n: number) => String(n).padStart(2, "0");
  return `utc:${day} ${month} ${String(shifted.getUTCDate()).padStart(2, " ")} ${two(shifted.getUTCHours())}:${two(shifted.getUTCMinutes())}:${two(shifted.getUTCSeconds())} ${shifted.getUTCFullYear()}`;
};

test.each([
  ["first", 1],
  ["in the middle", 5],
  ["last", 10],
])(
  "a live runner is ended when its current lock is %s among ten generations, judged on one look",
  async (_place, current) => {
    const rig = makeRig();
    const child = runner(join(rig.base, "state", "threads", "generations"), false);
    const dir = join(rig.base, "state", "threads", `t-${child.pid}`);
    mkdirSync(dir, { recursive: true });
    const own = await startByPs(rig.base, child.pid);
    if (own === undefined) throw new Error(`no start for ${child.pid}`);
    for (let generation = 1; generation <= 10; generation += 1) {
      const started_at = generation === current ? own : earlier(own, generation * 7);
      writeFileSync(
        join(dir, `runner.${generation}.json`),
        JSON.stringify({ at: "now", pid: child.pid, started_at }),
      );
    }
    rig.set("PATH", `${firstLookOnly(rig.base)}:${process.env["PATH"] ?? ""}`);

    expect(() => rig.dispose()).not.toThrow();

    expect(existsSync(rig.base)).toBe(false);
    expect(await gone(child.pid)).toBe(true);
  },
);

test("a runner that is gone when it is signalled counts as gone, and the rig is still undone", async () => {
  const rig = makeRig();
  const before = process.env[SWITCH];
  rig.set(SWITCH, "hold");
  const child = runner(join(rig.base, "state", "threads", "idle"), false);
  lock(rig.base, child);
  const original = process.kill.bind(process);
  const kill = spyOn(process, "kill").mockImplementation((pid, signal) => {
    if (pid === child.pid && signal === "SIGKILL")
      throw Object.assign(new Error(`kill ${pid} ESRCH`), { code: "ESRCH" });
    return original(pid, signal);
  });
  try {
    expect(() => rig.dispose()).not.toThrow();
  } finally {
    kill.mockRestore();
  }

  expect(existsSync(rig.base)).toBe(false);
  expect(process.env[SWITCH]).toBe(before);
});

test("a process a lock under the rig names but the rig did not start is never signalled", async () => {
  const rig = makeRig();
  const outside = realpathSync(mkdtempSync(join(tmpdir(), "omo-harness-foreign-")));
  elsewhere.push(outside);
  const child = runner(join(outside, "threads", "foreign"), false);
  lock(rig.base, child);

  rig.dispose();
  child.kill("SIGTERM");
  await child.exited;

  expect(child.signalCode).toBe("SIGTERM");
});

// A runner that survives its signal cannot be seen to exit: the rig keeps its folder and fails,
// whether the process table says it still runs or cannot be read at all.
const stubborn = (rig: ReturnType<typeof makeRig>) => {
  const child = runner(join(rig.base, "state", "threads", "stubborn"), false);
  lock(rig.base, child);
  const original = process.kill.bind(process);
  const kill = spyOn(process, "kill").mockImplementation((pid, signal) =>
    pid === child.pid && signal === "SIGKILL" ? true : original(pid, signal),
  );
  return { child, kill };
};

test("a runner of the rig not seen to exit fails the dispose and keeps its folder", async () => {
  const rig = makeRig();
  elsewhere.push(rig.base);
  const before = process.env[SWITCH];
  rig.set(SWITCH, "hold");
  const { child, kill } = stubborn(rig);
  try {
    expect(() => rig.dispose()).toThrow(String(child.pid));
  } finally {
    kill.mockRestore();
  }

  expect(existsSync(rig.base)).toBe(true);
  expect(process.env[SWITCH]).toBe(before);
}, 60_000);

test("a runner whose state cannot be read is not taken for gone: the dispose fails and keeps its folder", async () => {
  const rig = makeRig();
  elsewhere.push(rig.base);
  const child = runner(join(rig.base, "state", "threads", "unread"), false);
  lock(rig.base, child);
  const broken = realpathSync(mkdtempSync(join(tmpdir(), "omo-harness-no-ps-")));
  elsewhere.push(broken);
  writeFileSync(join(broken, "ps"), "#!/bin/sh\nexit 1\n");
  chmodSync(join(broken, "ps"), 0o755);
  rig.set("PATH", `${broken}:${process.env["PATH"] ?? ""}`);

  expect(() => rig.dispose()).toThrow(String(child.pid));

  expect(existsSync(rig.base)).toBe(true);
}, 60_000);

// A ps that answers its first start-time question and fails every later one, as a process table
// that becomes unreadable mid-dispose would: any decision made from a later look is unfounded.
const psOnce = (): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "omo-harness-ps-once-")));
  elsewhere.push(dir);
  const real = Bun.which("ps") ?? "/bin/ps";
  writeFileSync(
    join(dir, "ps"),
    `#!/bin/sh\ncase "$*" in *lstart=*) if [ -e "${dir}/asked" ]; then exit 1; fi; : > "${dir}/asked";; esac\nexec "${real}" "$@"\n`,
  );
  chmodSync(join(dir, "ps"), 0o755);
  return `${dir}:${process.env["PATH"] ?? ""}`;
};

// Gone, or a zombie that runs nothing more, as the real process table says.
const ended = (pid: number): boolean => {
  const state = Bun.spawnSync(["ps", "-o", "stat=", "-p", String(pid)])
    .stdout.toString()
    .trim();
  return state === "" || state.startsWith("Z");
};

const matchingPids = (pattern: string): number[] =>
  Bun.spawnSync(["pgrep", "-f", pattern])
    .stdout.toString()
    .split(/\s+/)
    .filter(Boolean)
    .map(Number);

test("a runner of the rig is ended even when the process table fails after its first look", async () => {
  const rig = makeRig();
  const child = runner(join(rig.base, "state", "threads", "second-look"), true);
  lock(rig.base, child);
  rig.set("PATH", psOnce());

  rig.dispose();

  expect(ended(child.pid)).toBe(true);
  expect(existsSync(rig.base)).toBe(false);
});

test("a fake's child is ended even when the process table fails after its first look", async () => {
  const rig = makeRig();
  const child = runner(join(rig.base, "fake-child"), true);
  const record = process.env["HARNESS_KIT_RECORD"] ?? "";
  writeFileSync(
    record,
    `${JSON.stringify({ pid: child.pid, kind: "spawned", started_at: startOf(child.pid) })}\n`,
  );
  rig.set("PATH", psOnce());

  expect(() => rig.dispose()).toThrow("children still alive");

  expect(ended(child.pid)).toBe(true);
});

// A conformance bench records each agent it starts in its own facts.ndjson under the rig. A test
// that times out before the kit closes its benches leaves those agents running (sisyphuslabs/omo-harness-skill#205): the
// rig's dispose ends them, and fails as for any child left alive.
test("an agent a conformance bench under the rig recorded is ended by the dispose", () => {
  const rig = makeRig();
  const child = runner(join(rig.base, "kit-agent"), false);
  const bench = join(rig.base, "kit", "acp-v2", "A15-STATE", "recover");
  mkdirSync(bench, { recursive: true });
  writeFileSync(
    join(bench, "facts.ndjson"),
    `${JSON.stringify({ pid: child.pid, kind: "launch", argv: [], env_keys: [], started_at: startOf(child.pid) })}\n`,
  );

  expect(() => rig.dispose()).toThrow(`children still alive: ${child.pid}`);

  expect(ended(child.pid)).toBe(true);
  expect(existsSync(rig.base)).toBe(false);
});

// A probe a bench started is ended like its agents; a launch that ran inside its runner is that
// runner's own pid, never signalled as a bench's.
test("a bench's probe is ended by the dispose, and an in-process launch is never signalled", () => {
  const rig = makeRig();
  const probe = runner(join(rig.base, "kit-probe"), false);
  const inline = runner(join(rig.base, "kit-inline"), false);
  const bench = join(rig.base, "kit", "acp-v1", "C01", "probe");
  mkdirSync(bench, { recursive: true });
  writeFileSync(
    join(bench, "facts.ndjson"),
    [
      JSON.stringify({ pid: probe.pid, kind: "probe", started_at: startOf(probe.pid) }),
      JSON.stringify({
        pid: inline.pid,
        kind: "launch",
        argv: [],
        env_keys: [],
        in_process: true,
        started_at: startOf(inline.pid),
      }),
    ].join("\n") + "\n",
  );

  expect(() => rig.dispose()).toThrow(`children still alive: ${probe.pid}`);

  expect(ended(probe.pid)).toBe(true);
  expect(ended(inline.pid)).toBe(false);
});

// A pid read from facts.ndjson is signalled only while the process holding it started when the
// fact says: the same pid with another start is a reused one and is left alone.
test("a bench fact whose pid now belongs to another process is never signalled", () => {
  const rig = makeRig();
  const child = runner(join(rig.base, "kit-agent"), false);
  const bench = join(rig.base, "kit", "acp-v2", "A15-STATE", "recover");
  mkdirSync(bench, { recursive: true });
  writeFileSync(
    join(bench, "facts.ndjson"),
    `${JSON.stringify({ pid: child.pid, kind: "launch", argv: [], env_keys: [], started_at: "Mon Jan  1 00:00:00 2001" })}\n`,
  );

  rig.dispose();

  expect(ended(child.pid)).toBe(false);
});

test("a runner whose older lock under the rig names its pid with another start is still ended", async () => {
  const rig = makeRig();
  const child = runner(join(rig.base, "state", "threads", "generations"), true);
  const dir = join(rig.base, "state", "threads", "generations");
  for (let generation = 1; generation <= 8; generation++) {
    writeFileSync(
      join(dir, `runner.${generation}.json`),
      JSON.stringify({
        at: "then",
        pid: child.pid,
        started_at: `Mon Jan  ${generation} 00:00:00 2001`,
      }),
    );
  }
  writeFileSync(
    join(dir, "runner.9.json"),
    JSON.stringify({ at: "now", pid: child.pid, started_at: startOf(child.pid) }),
  );

  rig.dispose();

  expect(ended(child.pid)).toBe(true);
  expect(existsSync(rig.base)).toBe(false);
});

// A live process the rig recorded without any start time cannot be told apart from a stranger
// that took its pid: it is neither killed nor ignored, and the rig keeps its folder and fails.
test("a fake's live child recorded with no start time fails the dispose and keeps the folder", async () => {
  const rig = makeRig();
  elsewhere.push(rig.base);
  const child = runner(join(rig.base, "fake-child"), true);
  writeFileSync(
    process.env["HARNESS_KIT_RECORD"] ?? "",
    `${JSON.stringify({ pid: child.pid, kind: "launch", argv: [] })}\n`,
  );

  expect(() => rig.dispose()).toThrow(String(child.pid));

  expect(existsSync(rig.base)).toBe(true);
  expect(ended(child.pid)).toBe(false);
});

test("a runner lock with no start time for a live pid fails the dispose and keeps the folder", async () => {
  const rig = makeRig();
  elsewhere.push(rig.base);
  const child = runner(join(rig.base, "state", "threads", "unstamped"), true);
  const dir = join(rig.base, "state", "threads", "unstamped");
  writeFileSync(join(dir, "runner.1.json"), JSON.stringify({ at: "now", pid: child.pid }));

  expect(() => rig.dispose()).toThrow(String(child.pid));

  expect(existsSync(rig.base)).toBe(true);
  expect(ended(child.pid)).toBe(false);
});

test("a fake's child with two records is ended from one look at the process table", async () => {
  const rig = makeRig();
  const child = runner(join(rig.base, "fake-twice"), true);
  const started = startOf(child.pid);
  writeFileSync(
    process.env["HARNESS_KIT_RECORD"] ?? "",
    [
      JSON.stringify({
        pid: child.pid,
        kind: "launch",
        argv: [],
        started_at: "Mon Jan  1 00:00:00 2001",
      }),
      JSON.stringify({ pid: child.pid, kind: "spawned", started_at: started }),
      "",
    ].join("\n"),
  );
  rig.set("PATH", psOnce());

  expect(() => rig.dispose()).toThrow("children still alive");

  expect(ended(child.pid)).toBe(true);
});

// Only a launch or spawned record says which process a pid was; an input line the old process
// recorded says nothing about whoever holds its pid now.
test("a reused pid with an old launch and an old input record is left alone and the rig undone", () => {
  const rig = makeRig();
  const stranger = runner(join(rig.base, "reused"), false);
  const old = { pid: stranger.pid, started_at: "Mon Jan  1 00:00:00 2001" };
  writeFileSync(
    process.env["HARNESS_KIT_RECORD"] ?? "",
    [
      JSON.stringify({ ...old, kind: "launch", argv: [] }),
      JSON.stringify({ pid: stranger.pid, kind: "stdin", text: "hello" }),
      "",
    ].join("\n"),
  );

  expect(() => rig.dispose()).not.toThrow();

  expect(existsSync(rig.base)).toBe(false);
  expect(ended(stranger.pid)).toBe(false);
});

// A far side's runner starts in a terminal the stand-in `hc run --bg` detaches. Held before it runs
// a line, it has written no lock and no seat: the rig knows it only from the stand-in's record.
test("a far runner caught before its seat record has exited before the rig's folder is removed", async () => {
  const rig = makeRig();
  const bin = join(rig.base, "bin");
  mkdirSync(bin, { recursive: true });
  symlinkSync(join(import.meta.dir, "support", "fake-reach.sh"), join(bin, "hc"));
  const gate = armBunGate(rig.base);
  const thread = join(rig.base, "far", "state", "threads", "held");
  mkdirSync(thread, { recursive: true });
  const started = Bun.spawnSync(
    [join(bin, "hc"), "run", "--bg", "--", "bun", RUNNER, thread, "1"],
    { env: { ...process.env, PATH: gate.path(process.env["PATH"] ?? "") } },
  );
  expect(started.exitCode).toBe(0);
  await reached(gate.reached);
  const held = matchingPids(thread);
  expect(held.length).toBe(1);
  const [pid] = held;
  if (pid === undefined) throw new Error("no held runner");
  try {
    expect(() => rig.dispose()).not.toThrow();

    expect(existsSync(rig.base)).toBe(false);
    expect(await gone(pid)).toBe(true);
  } finally {
    // Ended whatever the rig did, so a failure leaves nothing running.
    if (!ended(pid)) endProcess(pid);
  }
});

// A start the stand-in could not read is no evidence the pid is the one it started: the rig keeps
// its folder and fails rather than take a live pid for someone else's.
test("a far terminal recorded with no readable start keeps the folder and fails the dispose", () => {
  const rig = makeRig();
  const live = Bun.spawn(["sleep", "600"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  spawned.push(live);
  const record = process.env["HARNESS_KIT_RECORD"] ?? "";
  writeFileSync(
    record,
    `${JSON.stringify({ pid: live.pid, kind: "terminal", started_at: "" })}\n`,
    {
      flag: "a",
    },
  );

  expect(() => rig.dispose()).toThrow(String(live.pid));

  expect(existsSync(rig.base)).toBe(true);
  rmSync(rig.base, { recursive: true, force: true });
});

// A lookup of a recorded runner's start that never answers is no answer: the rig gives up within
// its bound, keeps its folder and fails naming the pid, instead of waiting for ever.
test("a recorded runner whose start lookup never answers keeps the folder and fails the dispose", async () => {
  const rig = makeRig();
  const child = runner(join(rig.base, "state", "threads", "silent"), false);
  const started_at = await startByPs(rig.base, child.pid);
  const dir = join(rig.base, "state", "threads", `t-${child.pid}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "runner.1.json"),
    JSON.stringify({ at: "now", pid: child.pid, started_at }),
  );
  const bin = join(rig.base, "silent-ps");
  mkdirSync(bin);
  const holdFor = `600.${Date.now() % 100_000}`;
  writeFileSync(
    join(bin, "ps"),
    `#!/bin/sh\ncase "$*" in *lstart*) exec sleep ${holdFor} ;; esac\nexec /bin/ps "$@"\n`,
  );
  chmodSync(join(bin, "ps"), 0o755);
  rig.set("PATH", `${bin}:${process.env["PATH"] ?? ""}`);
  try {
    expect(() => rig.dispose()).toThrow(String(child.pid));

    expect(existsSync(rig.base)).toBe(true);
  } finally {
    for (const pid of matchingPids(`sleep ${holdFor}`)) endProcess(pid);
    rmSync(rig.base, { recursive: true, force: true });
  }
}, 60_000);

test("testEnv and clientFor ignore leaked kit switches in process.env and restoreEnv cleans synchronously", () => {
  const dirty = makeRig();
  const next = makeRig();
  try {
    dirty.hold();

    expect(testEnv(next)[KIT_ENV.mode]).toBeUndefined();
    expect(testEnv(next)[KIT_ENV.hold]).toBeUndefined();
    const isolated = clientFor(next);
    expect(testEnv(next)[KIT_ENV.mode]).toBe("hold");
    expect(testEnv(next)[KIT_ENV.hold]).toBe(next.releaseFile);
    expect(isolated.settings.env[KIT_ENV.mode]).toBe("hold");
    expect(isolated.settings.env[KIT_ENV.hold]).toBe(next.releaseFile);
    expect(KIT_ENV.mode in isolated.settings.given).toBe(false);
    expect(KIT_ENV.hold in isolated.settings.given).toBe(false);

    next.set("FAKE_ECHO_STUBBORN", "1");
    expect(process.env["FAKE_ECHO_STUBBORN"]).toBe("1");
    next.restoreEnv();
    expect(process.env["FAKE_ECHO_STUBBORN"]).toBeUndefined();
    expect(process.env[KIT_ENV.mode]).toBeUndefined();
    expect(process.env[KIT_ENV.hold]).toBeUndefined();
  } finally {
    next.dispose();
    dirty.dispose();
  }
});

test("waitForHeld fails immediately when a turn ends before the expected held file arrives", async () => {
  const local = makeRig();
  try {
    const heldPath = join(local.base, "never.held");
    const resultPath = join(local.base, "result.json");
    writeFileSync(resultPath, JSON.stringify({ status: "error", error: "early boom" }));
    const err = await waitForHeld(heldPath, resultPath, 5_000).then(
      () => "ok",
      (cause: unknown) => String(cause),
    );
    expect(err).toContain("early boom");
  } finally {
    local.dispose();
  }
});
