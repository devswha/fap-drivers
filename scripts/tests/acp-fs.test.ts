import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  chmodSync,
  truncateSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { MAX_READ_BYTES, readTextFile, writeTextFile } from "../src/wire/acp/fs.ts";
import { rootSetOf } from "../src/wire/acp/roots.ts";
import type { Preset } from "../src/driver-kit/capabilities.ts";

// What the host answers the agent's fs/read_text_file and fs/write_text_file (plan 5.4 Files,
// clause A08): only inside the thread's root set, resolved through symlinks and compared by path
// segments, only regular files, and a write that controls execution or approval only under
// full-access.

let base: string;
let work: string;
let extra: string;
let outside: string;
beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "acp-fs-")));
  work = join(base, "work");
  extra = join(base, "extra");
  outside = join(base, "work-sibling");
  for (const dir of [work, extra, outside]) mkdirSync(dir);
  writeFileSync(join(work, "a.txt"), "one\ntwo\nthree\nfour\n");
  writeFileSync(join(outside, "secret.txt"), "secret\n");
});
afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

const roots = () => rootSetOf(work, ["../extra"]);
const read = async (path: string, more: Record<string, unknown> = {}) =>
  readTextFile(await roots(), { sessionId: "s", path, ...more });
const write = async (path: string, content: string, preset: Preset = "full-access") =>
  writeTextFile(await roots(), { sessionId: "s", path, content }, preset);

test("the root set is the thread's cwd and its add_dirs, each resolved to its real path", async () => {
  symlinkSync(work, join(base, "via-link"));
  expect(await rootSetOf(join(base, "via-link"), ["../extra"])).toEqual([work, extra]);
});

test("a read inside the root set answers the file, from a 1-based line and up to a limit", async () => {
  expect(await read(join(work, "a.txt"))).toEqual({
    result: { content: "one\ntwo\nthree\nfour\n" },
  });
  expect(await read(join(work, "a.txt"), { line: 2, limit: 2 })).toEqual({
    result: { content: "two\nthree\n" },
  });
  writeFileSync(join(extra, "b.txt"), "in add_dirs\n");
  expect(await read(join(extra, "b.txt"))).toEqual({ result: { content: "in add_dirs\n" } });
});

test("a missing file is -32002", async () => {
  const answer = await read(join(work, "nope.txt"));
  expect(answer).toMatchObject({ error: { code: -32002 } });
});

test("a path outside the root set is refused, though its name starts like a root's", async () => {
  // `work-sibling` shares the prefix `work`: a string prefix test would let it through.
  for (const path of [
    join(outside, "secret.txt"),
    join(work, "..", "work-sibling", "secret.txt"),
  ]) {
    const answer = await read(path);
    expect(answer).toMatchObject({ error: { code: -32602 } });
    expect(JSON.stringify(answer)).not.toContain("secret\\n");
  }
  expect(await write(join(outside, "new.txt"), "x")).toMatchObject({ error: { code: -32602 } });
  expect(() => readFileSync(join(outside, "new.txt"))).toThrow();
});

test("a relative path is refused for being relative, whatever folder the host runs in", async () => {
  const answer = await read("a.txt");
  expect(answer).toMatchObject({ error: { code: -32602 } });
  expect(JSON.stringify(answer)).toContain("the path is not absolute");
});

test("a symlink that leaves the root set is refused for reads and writes", async () => {
  symlinkSync(join(outside, "secret.txt"), join(work, "link.txt"));
  symlinkSync(outside, join(work, "dir-link"));
  expect(await read(join(work, "link.txt"))).toMatchObject({ error: { code: -32602 } });
  expect(await read(join(work, "dir-link", "secret.txt"))).toMatchObject({
    error: { code: -32602 },
  });
  expect(await write(join(work, "link.txt"), "overwritten")).toMatchObject({
    error: { code: -32602 },
  });
  expect(await write(join(work, "dir-link", "planted.txt"), "x")).toMatchObject({
    error: { code: -32602 },
  });
  expect(readFileSync(join(outside, "secret.txt"), "utf8")).toBe("secret\n");
  expect(() => readFileSync(join(outside, "planted.txt"))).toThrow();
});

test("a symlink that stays inside the root set is followed", async () => {
  symlinkSync(join(work, "a.txt"), join(work, "inner-link.txt"));
  expect(await read(join(work, "inner-link.txt"), { limit: 1 })).toEqual({
    result: { content: "one\n" },
  });
});

test("a target that is not a regular file is refused", async () => {
  mkdirSync(join(work, "folder"));
  execFileSync("mkfifo", [join(work, "pipe")]);
  for (const path of [join(work, "folder"), join(work, "pipe"), "/dev/zero"]) {
    expect(await read(path)).toMatchObject({ error: { code: -32602 } });
  }
  expect(await write(join(work, "folder"), "x")).toMatchObject({ error: { code: -32602 } });
});

test("a write creates the file and its missing folders inside the root set", async () => {
  expect(await write(join(work, "new", "deep", "c.txt"), "made\n")).toEqual({ result: {} });
  expect(readFileSync(join(work, "new", "deep", "c.txt"), "utf8")).toBe("made\n");
  expect(await write(join(work, "a.txt"), "replaced\n")).toEqual({ result: {} });
  expect(readFileSync(join(work, "a.txt"), "utf8")).toBe("replaced\n");
});

test("a write to a file that controls execution or approval needs full-access", async () => {
  mkdirSync(join(work, ".git", "hooks"), { recursive: true });
  const guarded = [
    join(work, ".git", "hooks", "pre-commit"),
    join(work, ".claude", "settings.json"),
    join(work, ".mcp.json"),
    join(work, "sub", ".codex", "config.toml"),
  ];
  for (const path of guarded) {
    expect(await write(path, "x", "accept-edits")).toMatchObject({ error: { code: -32602 } });
    expect(() => readFileSync(path)).toThrow();
  }
  for (const path of guarded) expect(await write(path, "x")).toEqual({ result: {} });
  // Reading such a file is no change, so any preset may read it.
  expect(await read(join(work, ".mcp.json"))).toEqual({ result: { content: "x" } });
});

test("a refusal names its reason in the answer and as a notice, never the file's content", async () => {
  const answer = await read(join(outside, "secret.txt"));
  expect(answer).toMatchObject({ notice: expect.stringContaining("outside the thread's folders") });
});

test("a write to a FIFO is refused at once, never left waiting for a reader", async () => {
  execFileSync("mkfifo", [join(work, "pipe")]);
  expect(await write(join(work, "pipe"), "x")).toMatchObject({ error: { code: -32602 } });
});

test("a file or folder the host cannot read is answered as an error, never thrown", async () => {
  writeFileSync(join(work, "locked.txt"), "locked\n");
  mkdirSync(join(work, "closed"));
  writeFileSync(join(work, "closed", "inner.txt"), "inner\n");
  chmodSync(join(work, "locked.txt"), 0o000);
  chmodSync(join(work, "closed"), 0o000);
  try {
    const locked = await read(join(work, "locked.txt"));
    const inner = await read(join(work, "closed", "inner.txt"));
    const written = await write(join(work, "closed", "new.txt"), "x");
    // A superuser reads past file modes; anyone else is refused.
    if (process.getuid?.() === 0) expect(locked).toEqual({ result: { content: "locked\n" } });
    else
      for (const answer of [locked, inner, written])
        expect(answer).toMatchObject({ error: { code: -32602 }, notice: expect.any(String) });
  } finally {
    chmodSync(join(work, "closed"), 0o755);
  }
});

test("a file past the read bound is refused before it is read", async () => {
  const big = join(work, "big.bin");
  writeFileSync(big, "");
  truncateSync(big, MAX_READ_BYTES + 1);
  const answer = await read(big);
  expect(answer).toMatchObject({ error: { code: -32602 } });
  expect(JSON.stringify(answer)).toContain("too large");
});

test("a guarded folder or file is guarded whatever its case", async () => {
  for (const path of [
    join(work, ".GIT", "config"),
    join(work, ".Claude", "settings.json"),
    join(work, ".MCP.json"),
  ])
    expect(await write(path, "x", "accept-edits")).toMatchObject({ error: { code: -32602 } });
});
