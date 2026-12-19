import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installScript } from "../src/device/install.ts";

// A stand-in bun for "bun add --cwd <folder> <package>@<version>": like bun, it adds the package
// to the nearest package.json at or above the folder, and reaches no registry.
const FAKE_BUN = `#!/bin/sh
dir=""; pkg=""
while [ $# -gt 0 ]; do
  case "$1" in --cwd) dir="$2"; shift ;; add) ;; *) pkg="\${1%@*}" ;; esac
  shift
done
while [ ! -f "$dir/package.json" ] && [ "$dir" != "/" ]; do dir=$(dirname "$dir"); done
[ -f "$dir/package.json" ] || exit 1
mkdir -p "$dir/node_modules/$pkg" && echo '{}' > "$dir/node_modules/$pkg/package.json"
`;

let base: string;
let home: string;
let upstream: string;
beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "omo-harness-install-")));
  home = join(base, "home");
  upstream = join(base, "upstream");
  mkdirSync(join(base, "bin"));
  writeFileSync(join(base, "bin", "bun"), FAKE_BUN);
  chmodSync(join(base, "bin", "bun"), 0o755);
});
afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

const env = (): Record<string, string> => ({
  HOME: home,
  PATH: `${join(base, "bin")}:${process.env["PATH"] ?? ""}`,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.invalid",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.invalid",
});

const run = async (argv: string[], cwd: string, stdin?: string) => {
  const child = Bun.spawn(argv, {
    cwd,
    env: env(),
    stdin: stdin === undefined ? "ignore" : new Blob([stdin]),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { stdout, stderr, code };
};

const git = async (cwd: string, ...args: string[]): Promise<string> => {
  const ran = await run(["git", ...args], cwd);
  if (ran.code !== 0) throw new Error(`git ${args.join(" ")}: ${ran.stderr}`);
  return ran.stdout.trim();
};

const publish = async (): Promise<void> => {
  await git(base, "init", "-q", "-b", "master", upstream);
  await git(upstream, "commit", "-q", "--allow-empty", "-m", "first");
};

test("an update gets past the tracking ref of a deleted branch whose name a new branch uses as a folder", async () => {
  const src = join(home, ".fap-drivers-skill-src");
  await publish();
  await git(upstream, "branch", "docs");
  await git(base, "clone", "-q", upstream, src);
  await git(upstream, "branch", "-D", "docs");
  await git(upstream, "branch", "docs/surfaces");
  await git(upstream, "commit", "-q", "--allow-empty", "-m", "second");
  const head = await git(upstream, "rev-parse", "HEAD");

  const ran = await run(["sh", "-s"], base, installScript(upstream));

  expect(ran.stderr).not.toContain("cannot create");
  expect(ran.code).toBe(0);
  expect(await git(src, "rev-parse", "HEAD")).toBe(head);
  expect(realpathSync(join(home, ".agents", "skills", "fap-drivers"))).toBe(src);
});

test("a checkout that still tracks the repository the skill moved from is pointed at this one and updated", async () => {
  const src = join(home, ".fap-drivers-skill-src");
  const former = join(base, "former");
  await git(base, "init", "-q", "-b", "main", former);
  await git(former, "commit", "-q", "--allow-empty", "-m", "before the move");
  await git(base, "clone", "-q", former, src);
  await publish();
  const head = await git(upstream, "rev-parse", "HEAD");

  const ran = await run(["sh", "-s"], base, installScript(upstream));

  expect(ran.code).toBe(0);
  expect(await git(src, "remote", "get-url", "origin")).toBe(upstream);
  expect(await git(src, "rev-parse", "HEAD")).toBe(head);
});

test("a checkout left on a branch the repository no longer has is still updated", async () => {
  const src = join(home, ".fap-drivers-skill-src");
  const former = join(base, "former");
  await git(base, "init", "-q", "-b", "main", former);
  await git(former, "commit", "-q", "--allow-empty", "-m", "before the move");
  await git(base, "clone", "-q", "--single-branch", "-b", "main", former, src);
  await publish();
  const head = await git(upstream, "rev-parse", "HEAD");

  const ran = await run(["sh", "-s"], base, installScript(upstream));

  expect(ran.stderr).not.toContain("couldn't find remote ref");
  expect(ran.code).toBe(0);
  expect(await git(src, "rev-parse", "HEAD")).toBe(head);
});

test("a shipped install points the checkout at this repository too", async () => {
  const src = join(home, ".fap-drivers-skill-src");
  const former = join(base, "former");
  await git(base, "init", "-q", "-b", "main", former);
  await git(former, "commit", "-q", "--allow-empty", "-m", "before the move");
  await git(base, "clone", "-q", former, src);
  await publish();
  const head = await git(upstream, "rev-parse", "HEAD");
  await git(upstream, "update-ref", "refs/fap-drivers/install", head);
  const bundle = join(base, "bundle");
  await git(upstream, "bundle", "create", "-q", bundle, "refs/fap-drivers/install");
  const script = join(base, "install.sh");
  writeFileSync(script, installScript("https://example.invalid/unreachable"));
  const carried = Buffer.from(readFileSync(bundle)).toString("base64");

  const ran = await run(["sh", script, "", head], base, carried);

  expect(ran.code).toBe(0);
  expect(await git(src, "rev-parse", "HEAD")).toBe(head);
  expect(await git(src, "remote", "get-url", "origin")).toBe("https://example.invalid/unreachable");
});

test("the Agent SDK is added to a project of its own, not to one found above it", async () => {
  await publish();
  mkdirSync(home);
  writeFileSync(join(home, "package.json"), "{}\n");
  const added = join("node_modules", "@anthropic-ai", "claude-agent-sdk", "package.json");

  const ran = await run(["sh", "-s"], base, installScript(upstream));

  expect(ran.code).toBe(0);
  expect(existsSync(join(home, ".config", "fap-drivers", added))).toBe(true);
  expect(existsSync(join(home, "node_modules"))).toBe(false);
  expect(ran.stdout).toContain("claude_sdk=1");
});
