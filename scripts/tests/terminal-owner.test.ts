import { afterEach, beforeEach, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { endTerminal, verifiedHc } from "../src/bridges/terminal-owner.ts";
import { startTerminal, type Hc } from "../src/bridges/terminal-start.ts";
import { makeRig, type Rig } from "./support/rig.ts";

let rig: Rig;
beforeEach(() => {
  rig = makeRig();
});
afterEach(() => rig.dispose());

const thread = "00000000-0000-7000-8000-000000000001";
const name = "fap-one";
const instance = "00000000-0000-7000-8000-000000000002";
const labels = { "fap.thread": thread, "fap.instance": instance };
const owner = { ownership: "owned", thread, terminal_id: "t7", instance_id: instance };
const live = { address: "t7", state: "live", labels, status: { state: "idle" } };
const save = (record = owner) =>
  writeFileSync(join(rig.base, "terminal-owner.json"), JSON.stringify(record));
const pause = async () => {};

test("an unclaimed same-name terminal is never read, interrupted or adopted", async () => {
  const verbs: string[] = [];
  const raw: Hc = async (verb) => {
    verbs.push(verb ?? "");
    return verb === "run" ? { code: 1, out: "name taken" } : { code: 0, out: JSON.stringify(live) };
  };
  const hc = verifiedHc(thread, rig.base, raw);
  expect(await startTerminal(name, ["agent"], "/repo", { hc, pause })).toBe("name taken");
  expect((await hc("interrupt", name)).code).toBe(1);
  expect(verbs).toEqual(["run"]);
});

test("a recorded session without its receipt cannot start another terminal", async () => {
  let attempts = 0;
  const hc = verifiedHc(
    thread,
    rig.base,
    async () => {
      attempts++;
      return { code: 0, out: JSON.stringify(live) };
    },
    true,
  );
  expect(await startTerminal(name, ["agent"], "/repo", { hc, pause })).toContain("cannot verify");
  expect(attempts).toBe(0);
});

test("a borrowed terminal cannot be treated as owned, even with matching labels", async () => {
  save({ ...owner, ownership: "borrowed" });
  let attempts = 0;
  const hc = verifiedHc(thread, rig.base, async () => {
    attempts++;
    return { code: 0, out: JSON.stringify(live) };
  });
  expect((await hc("interrupt", name)).code).toBe(1);
  expect(attempts).toBe(0);
});

test("the pinned terminal is checked immediately before sending, reading or interrupting", async () => {
  save();
  let seen = live;
  const requests: string[][] = [];
  const raw: Hc = async (...args) => {
    if (args[0] === "get") return { code: 0, out: JSON.stringify(seen) };
    requests.push(args);
    return { code: 0, out: "" };
  };
  const hc = verifiedHc(thread, rig.base, raw);
  expect(await startTerminal(name, ["agent"], "/repo", { hc, pause })).toBeUndefined();
  await hc("send", "--wait", "--", name, name);
  await hc("read", name, "--lines", "1");
  await hc("interrupt", name);
  for (const other of [
    { ...live, address: "t8" },
    { ...live, state: "finished" },
    { ...live, labels: { ...labels, "fap.instance": Bun.randomUUIDv7() } },
    { ...live, labels: { ...labels, "fap.thread": "other" } },
  ]) {
    seen = other;
    expect((await hc("send", "--wait", "--", name, "no")).code).toBe(1);
    expect((await hc("interrupt", name)).code).toBe(1);
    expect((await hc("read", name)).code).toBe(1);
    expect(await startTerminal(name, ["agent"], "/repo", { hc, pause })).toContain("cannot verify");
  }
  expect(requests).toEqual([
    ["send", "--wait", "--", "t7", name],
    ["read", "t7", "--lines", "1"],
    ["interrupt", "t7"],
  ]);
});

test("an unreadable receipt cannot be replaced by a new launch", async () => {
  save({ ...owner, thread: "different" });
  const hc = verifiedHc(thread, rig.base, async () => {
    throw new Error("unexpected hc call");
  });
  expect(await startTerminal(name, ["agent"], "/repo", { hc, pause })).toContain("cannot verify");
  expect(readFileSync(join(rig.base, "terminal-owner.json"), "utf8")).toContain("different");
});

test.each([true, false])(
  "the CLI close verifies the owner again after kill, changed: %s",
  async (changed) => {
    save();
    const bin = join(rig.base, "hc");
    const finished = { ...live, state: "finished", labels: changed ? {} : labels };
    writeFileSync(
      bin,
      `#!/bin/sh
echo "$*" >> "$HOME/calls"
case "$1" in
 get) if test -f "$HOME/killed"; then echo '${JSON.stringify(finished)}'; else echo '${JSON.stringify(live)}'; fi ;;
 kill) touch "$HOME/killed" ;;
esac
`,
      { mode: 0o755 },
    );
    const env = { HOME: rig.base, PATH: "/usr/bin:/bin", HC_SOCKET: join(rig.base, "gone.sock") };
    await endTerminal(
      {
        thread,
        thread_dir: rig.base,
        cwd: rig.base,
        binary: "test",
        model: "test",
        preset: "full-access",
        add_dirs: [],
        extra_args: [],
        env,
        hide: [],
      },
      { env, home: rig.base, which: () => bin },
    );
    const calls = readFileSync(join(rig.base, "calls"), "utf8").trim().split("\n");
    expect(calls).toEqual([
      "get --json t7",
      "kill --json t7",
      "get --json t7",
      ...(changed ? [] : ["rm --json t7"]),
    ]);
  },
);
