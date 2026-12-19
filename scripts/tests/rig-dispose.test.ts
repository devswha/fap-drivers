import { afterEach, expect, spyOn, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startOf } from "../src/conformance/protocol.ts";
import { makeRig } from "./support/rig.ts";

// A test rig removes its folder only once no runner it owns can still write there: a runner is
// the rig's when its command line runs the SDK's runner on a thread under the rig and its start
// time is the one its lock recorded. One that is already gone when it is signalled counts as
// gone, the environment is put back and the folder removed all the same, and a process the rig
// does not own is never signalled, whatever a lock under the rig says.

const RUNNER = join(import.meta.dir, "..", "src", "core", "runner.ts");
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
