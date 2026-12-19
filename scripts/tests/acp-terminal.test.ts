import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import {
  existsSync,
  fstatSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isRecord } from "../src/core/disk/files.ts";
import type { VocabularyBody } from "../src/core/events/vocabulary.ts";
import { openTerminals, type Terminals } from "../src/wire/acp/terminal.ts";

// What the host answers the agent's terminal/* requests (plan 5.4 Terminals, clause A09): a
// command started without a shell in a folder of the thread's root set, its output kept up to
// the agent's byte limit, and every process it started gone once the terminal is killed,
// released, or the terminals are closed.

let base: string;
let work: string;
let told: VocabularyBody[];
let terminals: Terminals;
let heard: ((event: VocabularyBody) => void) | undefined;
beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "acp-terminal-")));
  work = join(base, "work");
  mkdirSync(join(work, "sub"), { recursive: true });
  mkdirSync(join(base, "outside"));
  told = [];
  terminals = openTerminals({
    roots: [work],
    cwd: work,
    env: { PATH: process.env["PATH"] ?? "" },
    hide: [],
    tell: (event) => {
      told.push(event);
      heard?.(event);
    },
  });
});
afterEach(async () => {
  await terminals.close();
  for (const reader of readers.splice(0)) reader.kill();
  rmSync(base, { recursive: true, force: true });
});

const never = new AbortController().signal;

const created = async (params: Record<string, unknown>): Promise<string> => {
  const answer = await terminals.create({ sessionId: "s", ...params });
  if (!("result" in answer)) throw new Error(JSON.stringify(answer));
  return String(answer.result["terminalId"]);
};
const waited = async (terminalId: string) => terminals.wait({ sessionId: "s", terminalId }, never);
const output = async (terminalId: string) => terminals.output({ sessionId: "s", terminalId });

// Settles when a terminal's output says `text`, so a test acts only once the command got there.
const said = (text: string): Promise<void> =>
  new Promise((resolve) => {
    let seen = "";
    heard = (event) => {
      if (event.kind !== "terminal_chunk") return;
      seen += Buffer.from(event.data, "base64").toString("utf8");
      if (seen.includes(text)) resolve();
    };
  });

// A FIFO a command opens as fd 3 before it starts anything, so every process it forks holds it
// too. The `cat` reading it ends only when the last holder has exited (a zombie holds nothing),
// which is the event a test waits on instead of looking at ps until a deadline.
const readers: Bun.Subprocess[] = [];
const held = async (): Promise<{ hold: string; released: Promise<number> }> => {
  const hold = join(base, `hold-${readers.length}`);
  await Bun.spawn(["mkfifo", hold]).exited;
  const reader = Bun.spawn(["cat", hold], { stdout: "ignore" });
  readers.push(reader);
  return { hold, released: reader.exited };
};

test("a command runs with its args in the thread's cwd, and its output and exit are answered", async () => {
  const id = await created({
    command: "sh",
    args: ["-c", 'pwd; printf "%s" "$GREETING"; exit 3'],
    env: [{ name: "GREETING", value: "hi" }],
  });
  expect(await waited(id)).toEqual({ result: { exitCode: 3, signal: null } });
  expect(await output(id)).toEqual({
    result: { output: `${work}\nhi`, truncated: false, exitStatus: { exitCode: 3, signal: null } },
  });
  expect(told[0]).toMatchObject({ kind: "terminal", terminal_id: id, cwd: work });
  const chunks = told.flatMap((event) =>
    event.kind === "terminal_chunk" ? [Buffer.from(event.data, "base64")] : [],
  );
  expect(Buffer.concat(chunks).toString("utf8")).toBe(`${work}\nhi`);
  expect(told.at(-1)).toMatchObject({ kind: "terminal", exit_status: { exit_code: 3 } });
});

test("no shell reads the command: its words and args are passed as they are", async () => {
  const planted = join(work, "planted");
  const spaced = await terminals.create({ sessionId: "s", command: `touch ${planted}` });
  expect(spaced).toMatchObject({ error: { code: -32602 } });
  const id = await created({ command: "echo", args: [`$(touch ${planted})`, "; touch", planted] });
  await waited(id);
  expect(await output(id)).toMatchObject({
    result: { output: `$(touch ${planted}) ; touch ${planted}\n` },
  });
  expect(existsSync(planted)).toBe(false);
});

test("a cwd inside the root set is used; one outside, or relative, is refused", async () => {
  const id = await created({ command: "pwd", cwd: join(work, "sub") });
  await waited(id);
  expect(await output(id)).toMatchObject({ result: { output: `${join(work, "sub")}\n` } });
  for (const cwd of [join(base, "outside"), "sub", join(work, "..", "outside")]) {
    expect(await terminals.create({ sessionId: "s", command: "pwd", cwd })).toMatchObject({
      error: { code: -32602 },
    });
  }
});

test("output past the byte limit is cut from its start, at a character boundary", async () => {
  // Three 3-byte characters with a limit of 4 bytes: the last whole character fits.
  const id = await created({ command: "printf", args: ["가나다"], outputByteLimit: 4 });
  await waited(id);
  expect(await output(id)).toMatchObject({ result: { output: "다", truncated: true } });
});

test("kill ends the process and keeps the terminal readable; release forgets it", async () => {
  const { hold, released } = await held();
  const started = said("started");
  const id = await created({
    command: "sh",
    args: ["-c", `exec 3>${hold}; sleep 30.941 & echo started; wait`],
  });
  await started;
  expect(await terminals.kill({ sessionId: "s", terminalId: id })).toEqual({ result: {} });
  const ended = await waited(id);
  expect(ended).toMatchObject({ result: { exitCode: null, signal: expect.any(String) } });
  expect(await released).toBe(0);
  expect(await output(id)).toMatchObject({ result: { output: "started\n" } });
  expect(await terminals.release({ sessionId: "s", terminalId: id })).toEqual({ result: {} });
  expect(await output(id)).toMatchObject({ error: { code: -32602 } });
});

test("closing the terminals leaves no process they started, children included", async () => {
  const { hold, released } = await held();
  const ready = said("ready");
  await created({
    command: "sh",
    args: ["-c", `exec 3>${hold}; sleep 30.951 & sleep 30.951 & echo ready; wait`],
  });
  await ready;
  const up = said("up");
  await created({ command: "sh", args: ["-c", `exec 3>${hold}; echo up; exec sleep 30.952`] });
  await up;
  await terminals.close();
  expect(await released).toBe(0);
});

test("a wait the agent cancels is answered -32800 and leaves the terminal running", async () => {
  // The command ends by itself once told to, so a kill would show as a signal instead of exit 7.
  const go = join(base, "go");
  await Bun.spawn(["mkfifo", go]).exited;
  const id = await created({ command: "sh", args: ["-c", `read line < ${go}; exit 7`] });
  const cancel = new AbortController();
  const waiting = terminals.wait({ sessionId: "s", terminalId: id }, cancel.signal);
  cancel.abort();
  expect(await waiting).toMatchObject({ error: { code: -32800 } });
  await Bun.spawn(["sh", "-c", `echo go > ${go}`]).exited;
  expect(await waited(id)).toEqual({ result: { exitCode: 7, signal: null } });
});

test("a failed terminal spawn closes its cwd without publishing or consuming an id", async () => {
  let directory: number | undefined;
  const spawn = spyOn(Bun, "spawn").mockImplementationOnce((...args: unknown[]) => {
    const options = args[1];
    if (isRecord(options) && Array.isArray(options["stdio"])) {
      const fd: unknown = options["stdio"][5];
      if (typeof fd === "number" && fstatSync(fd).isDirectory()) directory = fd;
    }
    throw new Error("synthetic spawn failure");
  });
  try {
    const answer = await terminals.create({ sessionId: "s", command: "true" });
    const fd = directory;
    if (fd === undefined) throw new Error("spawn did not receive an open directory");
    expect(() => fstatSync(fd)).toThrow(/EBADF/);
    expect(answer).toMatchObject({
      error: {
        code: -32602,
        message: "the command could not start (Error: synthetic spawn failure): true",
      },
    });
    expect(told).toEqual([]);
  } finally {
    spawn.mockRestore();
  }
  const id = await created({ command: "true" });
  expect(id).toBe("terminal-1");
  expect(await waited(id)).toMatchObject({ result: { exitCode: 0 } });
});

test("an unknown terminal and a command that does not exist are refused", async () => {
  expect(await output("nope")).toMatchObject({ error: { code: -32602 } });
  expect(await terminals.create({ sessionId: "s", command: "no-such-command-xyz" })).toMatchObject({
    error: { code: -32602 },
  });
});

// Every pid whose command line starts with `marker`, by ps (Linux and macOS). The guard's own
// command line carries the command's too, so a match anywhere would count it.
const withMarker = async (marker: string): Promise<number[]> => {
  const ps = Bun.spawn(["ps", "-A", "-o", "pid=,args="], { stdout: "pipe" });
  return (await new Response(ps.stdout).text()).split("\n").flatMap((line) => {
    const [pid, program = "", ...args] = line.trim().split(/\s+/);
    // The host starts a command by its resolved path, so the program is compared by its name.
    const named = [program.split("/").at(-1), ...args].join(" ");
    return named.startsWith(marker) ? [Number(pid)] : [];
  });
};

test("a command that leaves a background child holding its output still ends, and kill ends the child", async () => {
  const { hold, released } = await held();
  const id = await created({
    command: "sh",
    args: ["-c", `exec 3>${hold}; sleep 30.921 & echo started`],
  });
  expect(await waited(id)).toEqual({ result: { exitCode: 0, signal: null } });
  expect(readers.at(-1)?.exitCode).toBeNull();
  expect(await terminals.kill({ sessionId: "s", terminalId: id })).toEqual({ result: {} });
  expect(await released).toBe(0);
  expect(await terminals.release({ sessionId: "s", terminalId: id })).toEqual({ result: {} });
});

test("a terminal ends when the runner that started it dies", async () => {
  const { hold, released } = await held();
  const runner = join(base, "runner.ts");
  writeFileSync(
    runner,
    `import { openTerminals } from ${JSON.stringify(join(import.meta.dir, "../src/wire/acp/terminal.ts"))};
const cwd = ${JSON.stringify(work)};
const terminals = openTerminals({
  roots: [cwd],
  cwd,
  env: { PATH: process.env.PATH ?? "" },
  hide: [],
  tell: (event) => {
    if (event.kind === "terminal_chunk" && Buffer.from(event.data, "base64").toString().includes("ready"))
      console.log("READY");
  },
});
await terminals.create({ sessionId: "s", command: "sh", args: ["-c", ${JSON.stringify(`exec 3>${hold}; sleep 30.931 & echo ready; sleep 30.932`)}] });
await new Promise(() => undefined);
`,
  );
  const child = Bun.spawn([process.execPath, runner], { stdout: "pipe" });
  const reader = child.stdout.getReader();
  let printed = "";
  while (!printed.includes("READY")) {
    const { value, done } = await reader.read();
    if (done) break;
    printed += new TextDecoder().decode(value);
  }
  child.kill("SIGKILL");
  await child.exited;
  expect(printed).toContain("READY");
  expect(await released).toBe(0);
});

// The guard is a shell the host runs; nothing the agent puts in a terminal's env may reach it, or
// a variable such as BASH_FUNC_kill%% (exported shell functions, where /bin/sh is bash) could
// disarm it.
test("the agent's env reaches the command but never the guard", async () => {
  const seen = said("seen");
  const id = await created({
    command: "sh",
    args: ["-c", "sleep 30.971 & echo $OMO_P6_GUARD_MARK; wait"],
    env: [{ name: "OMO_P6_GUARD_MARK", value: "seen" }],
  });
  await seen;
  const [command] = await withMarker("sleep 30.971");
  if (command === undefined) throw new Error("the command never ran");
  const ps = Bun.spawn(["ps", "-A", "-o", "pid=,pgid="], { stdout: "pipe" });
  const group = (await new Response(ps.stdout).text())
    .split("\n")
    .map((line) => line.trim().split(/\s+/).map(Number))
    .find(([pid]) => pid === command)?.[1];
  const members = (
    await new Response(
      Bun.spawn(["ps", "-A", "-o", "pid=,pgid="], { stdout: "pipe" }).stdout,
    ).text()
  )
    .split("\n")
    .map((line) => line.trim().split(/\s+/).map(Number))
    .filter(([, pgid]) => pgid === group)
    .map(([pid]) => pid);
  const environments = await Promise.all(
    members.map(async (pid) => ({
      pid,
      text: await new Response(
        Bun.spawn(["ps", "eww", "-o", "command=", "-p", String(pid)], { stdout: "pipe" }).stdout,
      ).text(),
    })),
  );
  const guards = environments.filter(({ text }) => text.includes('trap ""'));
  expect(guards.length).toBeGreaterThanOrEqual(1);
  for (const guard of guards) expect(guard.text).not.toContain("OMO_P6_GUARD_MARK=seen");
  await terminals.kill({ sessionId: "s", terminalId: id });
});
