import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, readlinkSync, rmSync } from "node:fs";
import { join } from "node:path";
import { closeLinks } from "../src/link/select.ts";
import { ok } from "./support/client.ts";
import { standInCommand, writeLinks } from "./support/old-skill.ts";
import { CHOOSING, makeReach, routeStarts, type Reach } from "./support/reach.ts";
import { makeRig, type Rig } from "./support/rig.ts";

const MACHINES = JSON.stringify({ machines: [{ name: "box", state: "connected" }] });

let rig: Rig;
let reach: Reach;

beforeEach(() => {
  rig = makeRig();
  reach = makeReach(rig, "hc");
});

afterEach(async () => {
  await closeLinks();
  rig.dispose();
});

const git = async (cwd: string, ...args: string[]): Promise<string> => {
  const child = Bun.spawn(["git", ...args], {
    cwd,
    env: {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.invalid",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.invalid",
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code !== 0) throw new Error(`git ${args.join(" ")}: ${stderr}`);
  return stdout.trim();
};

// The far machine: its git reaches no repository (ls-remote fails there as it does without a
// credential), while the caller's reaches its own; bun adds packages without a registry.
const farPath = (): string => {
  reach.program(
    "git",
    `if [ "$1" = ls-remote ] && [ "$HOME" = '${reach.far}' ]; then echo "could not read Username" >&2; exit 128; fi
PATH=$(printf '%s' "$PATH" | sed "s|$(dirname "$0"):||")
exec git "$@"`,
  );
  const withBun = reach.program(
    "bun",
    `if [ "$1" = add ]; then
  while [ $# -gt 0 ]; do case "$1" in --cwd) dir="$2"; shift ;; *) pkg="\${1%@*}" ;; esac; shift; done
  mkdir -p "$dir/node_modules/$pkg" && echo '{}' > "$dir/node_modules/$pkg/package.json"
  exit 0
fi
exec '${process.execPath}' "$@"`,
  );
  return `${join(rig.base, "git-bin")}:${withBun}`;
};

// The caller's checkout, where install keeps it, cloned before the repository gained a commit,
// and a local commit of its own on top: what ships is the repository's master, fetched now.
const callerCheckout = async (): Promise<string> => {
  const upstream = join(rig.base, "upstream");
  const checkout = join(rig.base, ".fap-drivers-skill-src");
  await git(rig.base, "init", "-q", "-b", "master", upstream);
  await git(upstream, "commit", "-q", "--allow-empty", "-m", "first");
  await git(rig.base, "clone", "-q", upstream, checkout);
  await git(checkout, "commit", "-q", "--allow-empty", "-m", "local");
  await git(upstream, "commit", "-q", "--allow-empty", "-m", "second");
  return git(upstream, "rev-parse", "HEAD");
};

// herdr-core's own refusal of a name it does not know: exit 4, as the install script's old
// private "no GitHub access" code was.
const UNKNOWN =
  '{"error":{"code":-32000,"data":{"kind":"machine_unknown"},"message":"machine_unknown"}}';
const hcNotKnowing = (): string =>
  reach.program(
    "hc",
    `if [ "$1" = exec ]; then echo '${UNKNOWN}' >&2; exit 4; fi\nexec '${join(rig.base, "reach-bin", "hc")}' "$@"`,
  );

const refused = (answered: Awaited<ReturnType<ReturnType<Reach["client"]>["install"]>>) =>
  answered.kind === "error"
    ? {
        code: answered.error.code,
        link: answered.error.details?.["link"],
        via: answered.error.details?.["via"],
        github: /GitHub/.test(answered.error.message),
      }
    : answered;

test("a machine whose git cannot reach the repository is installed from a bundle of the caller's freshly fetched checkout", async () => {
  const shipped = await callerCheckout();
  rmSync(join(reach.far, ".agents", "skills", "fap-drivers"));

  const installed = ok(
    await reach.client({ PATH: farPath(), FAKE_HC_MACHINES: MACHINES }).device("box").install(),
  );

  expect(installed).toMatchObject({ device: "box", ok: true, head: shipped, shipped, bun: true });
  expect(installed).not.toHaveProperty("detail");
  const far = join(reach.far, ".fap-drivers-skill-src");
  expect(await git(far, "rev-parse", "HEAD")).toBe(shipped);
  expect(await git(far, "remote", "get-url", "origin")).toBe(
    "https://github.com/sisyphuslabs/fap-drivers",
  );
});

test("an install that stops early still says bun is on the far machine's PATH", async () => {
  rmSync(join(reach.far, ".agents", "skills", "fap-drivers"));
  mkdirSync(join(reach.far, ".agents", "skills", "fap-drivers"));

  const installed = ok(
    await reach.client({ PATH: farPath(), FAKE_HC_MACHINES: MACHINES }).device("box").install(),
  );

  expect(installed).toMatchObject({ device: "box", ok: false, bun: true });
  expect(installed.detail).toContain("exists and is not a link");
});

test("over herdr-core, a machine the core does not know is device_unavailable naming hc, never 'no GitHub access'", async () => {
  const answered = await reach
    .client({ PATH: hcNotKnowing(), FAKE_HC_MACHINES: MACHINES })
    .device("box")
    .install();

  expect(refused(answered)).toEqual({
    code: "device_unavailable",
    link: { phase: "not_reached", route: "exec" },
    via: "hc",
    github: false,
  });
});

test("over ssh, a machine whose session never opened is device_unavailable naming ssh", async () => {
  reach = makeReach(rig, "ssh");
  const PATH = reach.program(
    "ssh",
    "echo 'ssh: connect to host box port 22: Connection refused' >&2\nexit 255",
  );

  const answered = await reach.client({ PATH }).device("box").install();

  expect(refused(answered)).toEqual({
    code: "device_unavailable",
    link: { phase: "not_reached", route: "exec" },
    via: "ssh",
    github: false,
  });
});

// A git bundle of `commit` under the one ref install fetches, base64 as a caller ships it.
const bundleOf = async (repo: string, commit: string): Promise<string> => {
  const file = join(rig.base, "carried.bundle");
  await git(repo, "update-ref", "refs/fap-drivers/install", commit);
  await git(repo, "bundle", "create", "-q", file, "refs/fap-drivers/install");
  return Buffer.from(await Bun.file(file).arrayBuffer()).toString("base64");
};

test.each([
  ["a commit the far machine does not have", "elsewhere"],
  ["an older commit the far machine already has", "older"],
] as const)(
  "over a links.json pipe, a bundle that does not carry the shipped commit (%s) is refused and the install there is untouched",
  async (_, pointing) => {
    // The far machine's install: its checkout at the repository's second commit, the skill linked.
    const upstream = join(rig.base, "upstream");
    const farSource = join(reach.far, ".fap-drivers-skill-src");
    await git(rig.base, "init", "-q", "-b", "master", upstream);
    await git(upstream, "commit", "-q", "--allow-empty", "-m", "first");
    const older = await git(upstream, "rev-parse", "HEAD");
    await git(upstream, "commit", "-q", "--allow-empty", "-m", "second");
    await git(rig.base, "clone", "-q", upstream, farSource);
    const before = await git(farSource, "rev-parse", "HEAD");
    const linked = readlinkSync(join(reach.far, ".agents", "skills", "fap-drivers"));
    // What ships: a bundle of a third commit, named as some other commit.
    await git(upstream, "commit", "-q", "--allow-empty", "-m", "third");
    const bundle = await bundleOf(upstream, await git(upstream, "rev-parse", "HEAD"));
    const other = join(rig.base, "other");
    await git(rig.base, "init", "-q", "-b", "master", other);
    await git(other, "commit", "-q", "--allow-empty", "-m", "unrelated");
    const shipped = pointing === "older" ? older : await git(other, "rev-parse", "HEAD");
    writeLinks(rig.base, { box: standInCommand(rig.base) });
    hcNotKnowing();
    const PATH = `${join(rig.base, "hc-bin")}:${farPath()}`;

    const installed = ok(
      await reach
        .client({ ...CHOOSING, PATH, FAKE_HC_MACHINES: MACHINES })
        .device("box")
        .install({ ref: "origin/master", shipped, bundle }),
    );

    expect({ ok: installed.ok, detail: installed.detail?.split(":")[0] }).toEqual({
      ok: false,
      detail: "exit 5",
    });
    expect(installed.detail).toContain(`not the shipped ${shipped}`);
    expect(await git(farSource, "rev-parse", "HEAD")).toBe(before);
    expect(readlinkSync(join(reach.far, ".agents", "skills", "fap-drivers"))).toBe(linked);
    expect(routeStarts(reach)).toEqual(["link"]);
  },
);

test("a machine only links.json reaches is installed over that pipe, from a bundle of the caller's checkout when its git cannot reach the repository", async () => {
  const shipped = await callerCheckout();
  writeLinks(rig.base, { box: standInCommand(rig.base) });
  hcNotKnowing();
  const PATH = `${join(rig.base, "hc-bin")}:${farPath()}`;

  const installed = ok(
    await reach
      .client({ ...CHOOSING, PATH, FAKE_HC_MACHINES: MACHINES })
      .device("box")
      .install(),
  );

  expect(installed).toMatchObject({ device: "box", ok: true, head: shipped, shipped, bun: true });
  expect(await git(join(reach.far, ".fap-drivers-skill-src"), "rev-parse", "HEAD")).toBe(shipped);
  // Every step rode the one pipe links.json names; herdr-core, which does not know the name, ran
  // nothing.
  expect(routeStarts(reach)).toEqual(["link"]);
});
