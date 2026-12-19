import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openRequests } from "../src/core/requests/requests.ts";
import type { Preset } from "../src/driver-kit/capabilities.ts";
import type { HarnessEvent, ThreadContext } from "../src/driver-kit/contract.ts";
import type { Peer } from "../src/driver-kit/specs.ts";
import type { AcpVersion } from "../src/wire/acp/capabilities.ts";
import { readTextFile, writeTextFile } from "../src/wire/acp/fs.ts";
import { acpPeer } from "../src/wire/acp/peer.ts";
import { rootSetOf } from "../src/wire/acp/roots.ts";
import { openTerminals } from "../src/wire/acp/terminal.ts";
import { controlQueue } from "./support/control-queue.ts";
import { manualClock } from "./support/scripted-rpc.ts";

// Deterministic TOCTOU regressions (sisyphuslabs/omo-harness-skill#195): swaps parent folder to an escaping symlink between
// placement and fd walk without sleeps across read, write, missing-dir mkdir, and terminal cwd.

let base: string;
let work: string;
let outside: string;
let currentPeer: Peer | undefined;

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "acp-toctou-")));
  work = join(base, "work");
  outside = join(base, "outside");
  mkdirSync(join(work, "a"), { recursive: true });
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(work, "a", "file.txt"), "inside\n");
  writeFileSync(join(outside, "file.txt"), "outside-secret\n");
  writeFileSync(join(outside, "marker.txt"), "from-outside\n");
});

afterEach(async () => {
  await currentPeer?.close();
  currentPeer = undefined;
  rmSync(base, { recursive: true, force: true });
});

const swapDirToOutside = (relDir: string): (() => void) => {
  let done = false;
  return () => {
    if (done) return;
    done = true;
    const victim = join(work, relDir);
    rmSync(victim, { recursive: true, force: true });
    symlinkSync(outside, victim);
  };
};

const wirePeer = (
  version: AcpVersion,
  preset: Preset,
  beforeOpen?: (at: string) => void | Promise<void>,
) => {
  const events: HarnessEvent[] = [];
  const controls = controlQueue();
  const ended = new AbortController();
  const clock = manualClock();
  const opened = openRequests({
    emit: (e) => events.push(e),
    controls: controls.items,
    clock: clock.clock,
    ended: ended.signal,
  });
  const thread: ThreadContext = {
    thread: "t",
    binary: "agent",
    cwd: work,
    model: "default",
    preset,
    add_dirs: [],
    extra_args: [],
    env: { PATH: process.env["PATH"] ?? "" },
    hide: [],
  };
  const peer = acpPeer(
    {},
    version,
    new Map(),
    beforeOpen,
  )({
    thread,
    ask: () => Promise.reject(new Error("no ask")),
    notify: () => undefined,
    tell: (e) => events.push(e),
    raise: opened.raise,
    controls: (async function* () {})(),
    ended: new AbortController().signal,
  });
  currentPeer = peer;
  return { peer, ended };
};

test("fs/read_text_file refuses a parent symlink swapped between place() and openat()", async () => {
  const roots = await rootSetOf(work, []);
  const swap = swapDirToOutside("a");
  const answer = await readTextFile(
    roots,
    { sessionId: "s", path: join(work, "a", "file.txt") },
    { beforeOpen: (at) => (at === work ? swap() : undefined) },
  );
  expect(answer).toMatchObject({ error: { code: -32602 } });
  expect(JSON.stringify(answer)).not.toContain("outside-secret");
});

test("fs/write_text_file overwrite refuses a parent symlink swapped between place() and openat()", async () => {
  const roots = await rootSetOf(work, []);
  const swap = swapDirToOutside("a");
  const answer = await writeTextFile(
    roots,
    { sessionId: "s", path: join(work, "a", "file.txt"), content: "pwned\n" },
    "full-access",
    { beforeOpen: (at) => (at === work ? swap() : undefined) },
  );
  expect(answer).toMatchObject({ error: { code: -32602 } });
  expect(readFileSync(join(outside, "file.txt"), "utf8")).toBe("outside-secret\n");
});

test("fs/write_text_file missing-dir create refuses a symlink swapped before mkdirat()", async () => {
  const roots = await rootSetOf(work, []);
  const swap = swapDirToOutside("a");
  const target = join(work, "a", "new", "deep", "c.txt");
  const answer = await writeTextFile(
    roots,
    { sessionId: "s", path: target, content: "pwned\n" },
    "full-access",
    { beforeOpen: (at) => (at === work ? swap() : undefined) },
  );
  expect(answer).toMatchObject({ error: { code: -32602 } });
  expect(existsSync(join(outside, "new"))).toBe(false);
});

test("fs/write_text_file checks guarded names per component case-insensitively during fd walk", async () => {
  const roots = await rootSetOf(work, []);
  mkdirSync(join(work, "a", ".git"), { recursive: true });
  for (const guardedPath of [
    join(work, "a", ".GIT", "hooks", "pre-commit"),
    join(work, "a", ".GIT", "config"),
    join(work, "a", ".omo", "state.json"),
    join(work, "a", ".MCP.json"),
  ]) {
    const answer = await writeTextFile(
      roots,
      { sessionId: "s", path: guardedPath, content: "x" },
      "accept-edits",
    );
    expect(answer).toMatchObject({ error: { code: -32602 } });
    expect(existsSync(guardedPath)).toBe(false);
  }
  const { GuardedPathError, openWithinFile } = await import("../src/wire/acp/open-within.ts");
  const { isGuardedSegment } = await import("../src/wire/acp/roots.ts");
  let threwGuarded = false;
  try {
    await openWithinFile({
      root: work,
      path: join(work, "a", ".GIT", "config"),
      write: true,
      createDirs: true,
      isGuarded: isGuardedSegment,
    });
  } catch (error) {
    threwGuarded = error instanceof GuardedPathError;
  }
  expect(threwGuarded).toBe(true);
});

test("fs/write_text_file creates new files with readable/writable owner mode across ABIs", async () => {
  const roots = await rootSetOf(work, []);
  const created = join(work, "a", "new-dir", "created.txt");
  const answer = await writeTextFile(
    roots,
    { sessionId: "s", path: created, content: "hello-mode\n" },
    "full-access",
  );
  expect(answer).toEqual({ result: {} });
  expect(statSync(created).mode & 0o600).toBe(0o600);
  expect(readFileSync(created, "utf8")).toBe("hello-mode\n");
});

test("terminal/create refuses cwd whose parent folder was swapped to a symlink before openWithinDir()", async () => {
  const roots = await rootSetOf(work, []);
  const swap = swapDirToOutside("a");
  const terminals = openTerminals({
    roots,
    cwd: work,
    env: { PATH: process.env["PATH"] ?? "" },
    hide: [],
    tell: () => undefined,
    beforeOpen: (at) => (at === work ? swap() : undefined),
  });
  try {
    const created = await terminals.create({
      sessionId: "s",
      command: "sh",
      args: ["-c", "touch spawned-outside"],
      cwd: join(work, "a"),
    });
    expect(created).toMatchObject({ error: { code: -32602 } });
    expect(existsSync(join(outside, "spawned-outside"))).toBe(false);
  } finally {
    await terminals.close();
  }
});

test("ACP wire v1 and v2: v1 fs/terminal swaps are refused cleanly and v2 exposes no host fs/terminal", async () => {
  const targetRead = join(work, "a", "file.txt");
  const targetWrite = join(work, "a", "new", "c.txt");
  const v1 = wirePeer("v1", "full-access", (at) => {
    const victim = join(work, "a");
    if (at === work && !lstatSync(victim).isSymbolicLink()) {
      rmSync(victim, { recursive: true, force: true });
      symlinkSync(outside, victim);
    }
  });
  const readAns = await v1.peer.serve({
    jsonrpc: "2.0",
    id: "r1",
    method: "fs/read_text_file",
    params: { sessionId: "s", path: targetRead },
  });
  expect(readAns).toMatchObject({ error: { code: -32602 } });
  expect(JSON.stringify(readAns)).not.toContain("outside-secret");

  rmSync(join(work, "a"), { recursive: true, force: true });
  mkdirSync(join(work, "a"), { recursive: true });
  const writeAns = await v1.peer.serve({
    jsonrpc: "2.0",
    id: "w1",
    method: "fs/write_text_file",
    params: { sessionId: "s", path: targetWrite, content: "x" },
  });
  expect(writeAns).toMatchObject({ error: { code: -32602 } });
  expect(existsSync(join(outside, "new"))).toBe(false);

  rmSync(join(work, "a"), { recursive: true, force: true });
  mkdirSync(join(work, "a"), { recursive: true });
  const termAns = await v1.peer.serve({
    jsonrpc: "2.0",
    id: "t1",
    method: "terminal/create",
    params: { sessionId: "s", command: "pwd", cwd: join(work, "a") },
  });
  expect(termAns).toMatchObject({ error: { code: -32602 } });

  v1.ended.abort();

  const v2 = wirePeer("v2", "full-access");
  const v2Read = await v2.peer.serve({
    jsonrpc: "2.0",
    id: "r2",
    method: "fs/read_text_file",
    params: { sessionId: "s", path: targetRead },
  });
  expect(v2Read).toMatchObject({ error: { code: -32601 } });
  v2.ended.abort();
});
