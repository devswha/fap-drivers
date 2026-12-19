import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { VocabularyBody } from "../src/core/vocabulary.ts";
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

// A killed process stays a zombie until its parent reaps it; a zombie runs nothing.
const running = async (pid: number): Promise<boolean> => {
  const ps = Bun.spawn(["ps", "-o", "stat=", "-p", String(pid)], { stdout: "pipe" });
  const state = (await new Response(ps.stdout).text()).trim();
  return state !== "" && !state.startsWith("Z");
};
const stillRunning = async (pids: readonly number[]): Promise<number[]> =>
  (await Promise.all(pids.map(async (pid) => ((await running(pid)) ? [pid] : [])))).flat();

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
  const started = said("started");
  const id = await created({ command: "sh", args: ["-c", "sleep 30.941 & echo started; wait"] });
  await started;
  expect((await withMarker("sleep 30.941")).length).toBe(1);
  expect(await terminals.kill({ sessionId: "s", terminalId: id })).toEqual({ result: {} });
  const ended = await waited(id);
  expect(ended).toMatchObject({ result: { exitCode: null, signal: expect.any(String) } });
  expect(await gone("sleep 30.941")).toEqual([]);
  expect(await output(id)).toMatchObject({ result: { output: "started\n" } });
  expect(await terminals.release({ sessionId: "s", terminalId: id })).toEqual({ result: {} });
  expect(await output(id)).toMatchObject({ error: { code: -32602 } });
});

test("closing the terminals leaves no process they started, children included", async () => {
  const ready = said("ready");
  await created({ command: "sh", args: ["-c", "sleep 30.951 & sleep 30.951 & echo ready; wait"] });
  await ready;
  await created({ command: "sleep", args: ["30.952"] });
  expect((await appears("sleep 30.95", 3)).length).toBe(3);
  await terminals.close();
  expect(await gone("sleep 30.95")).toEqual([]);
});

test("a wait the agent cancels is answered -32800 and leaves the terminal running", async () => {
  const id = await created({ command: "sleep", args: ["30.961"] });
  const cancel = new AbortController();
  const waiting = terminals.wait({ sessionId: "s", terminalId: id }, cancel.signal);
  cancel.abort();
  expect(await waiting).toMatchObject({ error: { code: -32800 } });
  expect((await appears("sleep 30.961", 1)).length).toBe(1);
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

// A process that started has no event to wait on either: `count` of them are looked for until a
// bound, since the command runs only once exec-harness.ts has handed it over.
const appears = async (marker: string, count: number): Promise<number[]> => {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const found = await stillRunning(await withMarker(marker));
    if (found.length >= count || Date.now() > deadline) return found;
    await Bun.sleep(50);
  }
};

// A process that died has no event to wait on; its absence is checked until a bound.
const gone = async (marker: string): Promise<number[]> => {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const left = await stillRunning(await withMarker(marker));
    if (left.length === 0 || Date.now() > deadline) return left;
    await Bun.sleep(50);
  }
};

test("a command that leaves a background child holding its output still ends, and kill ends the child", async () => {
  const id = await created({ command: "sh", args: ["-c", "sleep 30.921 & echo started"] });
  expect(await waited(id)).toEqual({ result: { exitCode: 0, signal: null } });
  expect((await withMarker("sleep 30.921")).length).toBe(1);
  expect(await terminals.kill({ sessionId: "s", terminalId: id })).toEqual({ result: {} });
  expect(await gone("sleep 30.921")).toEqual([]);
  expect(await terminals.release({ sessionId: "s", terminalId: id })).toEqual({ result: {} });
});

test("a terminal ends when the runner that started it dies", async () => {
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
await terminals.create({ sessionId: "s", command: "sh", args: ["-c", "sleep 30.931 & echo ready; sleep 30.932"] });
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
  expect((await withMarker("sleep 30.93")).length).toBe(2);
  child.kill("SIGKILL");
  await child.exited;
  expect(await gone("sleep 30.93")).toEqual([]);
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
