import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { connect } from "../sdk.ts";
import { setCeilings } from "./support/ceilings.ts";
import { ok } from "./support/client.ts";
import { kit } from "../src/driver-kit/kit.ts";
import {
  legacySurface,
  ownSurface,
  surfacesOf,
  surfacesProblem,
} from "../src/driver-kit/surfaces.ts";
import { driver as agy } from "../src/drivers/agy.ts";
import { driver as claude } from "../src/drivers/claude.ts";
import { driver as codex } from "../src/drivers/codex.ts";
import type { Host, ThreadContext, TurnIo } from "../src/driver-kit/contract.ts";
import { surfaceRig, errorOf } from "./support/surface-rig.ts";

const { rig, envWith } = surfaceRig();

const recorder = (name: string, help: string): { bin: string; log: string } => {
  const dir = join(rig().base, `${name}-bin`);
  mkdirSync(dir, { recursive: true });
  const log = join(dir, "argv.log");
  const bin = join(dir, name);
  writeFileSync(bin, `#!/bin/sh\necho "$*" >> '${log}'\necho '${help}'\n`);
  chmodSync(bin, 0o755);
  return { bin, log };
};

test.each(["claude", "codex"])(
  "a %s terminal thread under accept-edits is refused before anything starts",
  async (harness) => {
    const { bin, log } = recorder(harness, "--no-daemon");
    const caller = connect({ env: envWith(), home: rig().base, bins: { [harness]: bin } });

    const refused = await caller.thread_create({
      harness,
      surface: "terminal",
      permission_preset: "accept-edits",
      prompt: "hello",
    });

    expect(errorOf(refused)).toMatchObject({ code: "unsupported" });
    expect(JSON.stringify(errorOf(refused))).toContain(
      '"id":"terminal","reason":"preset_unsupported"',
    );
    expect(existsSync(log)).toBe(false);
  },
);

const context: ThreadContext = {
  thread: "t",
  binary: "/opt/bin/agent",
  cwd: "/",
  model: "m",
  preset: "full-access",
  add_dirs: [],
  extra_args: [],
  env: {},
  hide: [],
};

// What the terminal surface would start, read from the spawn it asks for and answered by an
// exit, so nothing runs.
const launched = async (
  driver: typeof claude,
  surface = "terminal",
  current = context,
): Promise<readonly string[]> => {
  const terminal = surfacesOf(driver(kit)).find((each) => each.id === surface);
  let argv: readonly string[] = [];
  const io: TurnIo = {
    emit: () => undefined,
    recorded: () => Promise.resolve({ lines: [], stderr: "", steps: [] }),
    record: () => Promise.resolve(),
    session: () => undefined,
    spawn: (command) => {
      argv = command.argv;
      return {
        pid: 0,
        exited: Promise.resolve({ code: 1, signal: null }),
        stdin: { write: () => undefined, end: () => undefined },
        lines: (async function* () {})(),
        stderr: () => Promise.resolve(""),
      };
    },
    interrupted: new AbortController().signal,
    interruptAnswered: () => Promise.resolve(),
    interruptTaken: () => undefined,
    steers: (async function* () {})(),
    controls: (async function* () {})(),
  };
  await terminal?.open(current).run({ turn_id: "t0001", message: "hi", model: "m" }, io);
  return argv;
};

test("a full-access terminal launches the CLI with its bypass flags through the bridge", async () => {
  expect((await launched(claude)).slice(-3)).toEqual([
    "--",
    "/opt/bin/agent",
    "--dangerously-skip-permissions",
  ]);
  expect((await launched(codex)).slice(-4)).toEqual([
    "--",
    "/opt/bin/agent",
    "--dangerously-bypass-approvals-and-sandbox",
    "--no-daemon",
  ]);
});

const hostWith = (codexHome: string): Host => ({
  env: { CODEX_HOME: codexHome, PATH: process.env["PATH"] ?? "" },
  home: rig().base,
  which: (name) => (name === "hc" ? "/opt/bin/hc" : undefined),
});

test("the codex terminal needs a codex whose help lists --no-daemon and never reaches a daemon", async () => {
  const codexHome = join(rig().base, "codex-home");
  mkdirSync(join(codexHome, "app-server-control"), { recursive: true });
  let connections = 0;
  const socket = Bun.listen({
    unix: join(codexHome, "app-server-control", "app-server-control.sock"),
    socket: {
      open: () => {
        connections++;
      },
      data: () => undefined,
    },
  });
  const terminal = surfacesOf(codex(kit)).find((each) => each.id === "terminal");
  const older = recorder("codex-old", "Usage: codex [OPTIONS]");
  const newer = recorder("codex-new", "  --no-daemon  run without a daemon");
  const host = hostWith(codexHome);
  const facts = { env_given: false };

  const refused = await terminal?.usable?.(host, older.bin, facts);
  const usable = await terminal?.usable?.(host, newer.bin, facts);
  socket.stop(true);

  expect(refused).toMatchObject({ ok: false, reason: "daemon_not_excludable" });
  expect(usable).toEqual({ ok: true });
  expect(readFileSync(older.log, "utf8").trim()).toBe("--help");
  expect(readFileSync(newer.log, "utf8").trim()).toBe("--help");
  expect(connections).toBe(0);
});

test("a record from before surfaces resolves to the driver's own code", () => {
  expect(legacySurface(claude(kit))).toBe("print");
  expect(legacySurface(codex(kit))).toBe("exec");
  expect(legacySurface(agy(kit))).toBe("default");
  // The opt-in terminal follows the automatic candidates.
  expect(
    surfacesOf(claude(kit))
      .map((each) => each.id)
      .slice(-3),
  ).toEqual(["print", "terminal", "terminal-interactive"]);
  expect(
    surfacesOf(codex(kit))
      .map((each) => each.id)
      .slice(-3),
  ).toEqual(["exec", "terminal", "terminal-interactive"]);
});

test("a surface list that breaks a claim or an id is named in the registry's reason", () => {
  const own = ownSurface(agy(kit), "one");
  const claimed = { ...own, capabilities: { ...own.capabilities, account: true } };
  const hooked = { ...own, fork: () => Promise.resolve({ id: "s" }) };

  expect(surfacesProblem([own, own])).toBe('surfaces[1].id "one" is not unique');
  expect(surfacesProblem([claimed])).toContain("account is present exactly when");
  expect(surfacesProblem([hooked])).toContain("fork is present exactly when");
  expect(surfacesProblem([])).toBe("surfaces is not a non-empty list");
  expect(surfacesProblem(undefined)).toBeUndefined();
});

test("an old record resolves to its legacy surface by id, not by a shared open", () => {
  const own = agy(kit);
  const driver = { ...own, surfaces: [ownSurface(own, "rich"), ownSurface(own, "default")] };

  expect(legacySurface(driver)).toBe("default");
});

test("only the exact --no-daemon option counts, and a missing binary is a reason, not a throw", async () => {
  const terminal = surfacesOf(codex(kit)).find((each) => each.id === "terminal");
  const longer = recorder("codex-longer", "  --no-daemon-status  show status");
  const host = hostWith(join(rig().base, "codex-home-2"));
  const facts = { env_given: false };

  expect(await terminal?.usable?.(host, longer.bin, facts)).toMatchObject({
    ok: false,
    reason: "daemon_not_excludable",
  });
  expect(await terminal?.usable?.(host, join(rig().base, "no-such-codex"), facts)).toMatchObject({
    ok: false,
    reason: "not_runnable",
  });
});

test("the --no-daemon option counts in a synopsis and not as part of a longer word", async () => {
  const terminal = surfacesOf(codex(kit)).find((each) => each.id === "terminal");
  const host = hostWith(join(rig().base, "codex-home-3"));
  const facts = { env_given: false };
  const bracketed = recorder("codex-usage", "Usage: codex [--no-daemon]");
  const dotted = recorder("codex-dotted", "Options: --no-daemon.status");

  expect(await terminal?.usable?.(host, bracketed.bin, facts)).toEqual({ ok: true });
  expect(await terminal?.usable?.(host, dotted.bin, facts)).toMatchObject({
    ok: false,
    reason: "daemon_not_excludable",
  });
});

const interactive = {
  surface: "terminal-interactive",
  requests: "wait",
  permission_preset: "full-access",
} as const;

for (const factory of [agy, claude, codex]) {
  const harness = factory(kit).id;
  test(`${harness} starts its native UI with no permission, model or daemon overrides`, async () => {
    const selected = { ...context, requests: "wait" as const };
    expect((await launched(factory, interactive.surface, selected)).slice(-3)).toEqual([
      "--interactive",
      "--",
      selected.binary,
    ]);
    const resumed = { ...selected, session: { id: "fap-t" } };
    expect((await launched(factory, interactive.surface, resumed)).slice(-3)).toEqual([
      "--interactive-resume",
      "--",
      selected.binary,
    ]);
  });

  test(`${harness} requires an explicit native terminal, wait policy and ceiling`, async () => {
    const caller = connect({ env: envWith(), home: rig().base });
    for (const bad of [
      { surface: interactive.surface, requests: "wait" },
      { surface: interactive.surface, permission_preset: "full-access" },
      { ...interactive, requests: "preset" },
      { ...interactive, requests: { answer_ms: 15 } },
      { ...interactive, permission_preset: "read-only" },
      { ...interactive, permission_preset: "auto" },
      { ...interactive, session: "existing" },
      { ...interactive, extra_args: ["--dangerously-skip-permissions"] },
      { ...interactive, config: { approval_policy: "never" } },
      { ...interactive, add_dirs: ["/tmp"] },
      { ...interactive, model: "different" },
      { ...interactive, checks: [{ id: "test", command: "true" }] },
    ] as const) {
      const denied = await caller.thread_create({ harness, ...bad });
      expect(errorOf(denied)).toMatchObject({ code: "unsupported" });
    }
    expect(ok(await caller.thread_list()).threads).toHaveLength(0);
    const created = ok(await caller.thread_create({ harness, ...interactive })).thread;
    expect(created).toMatchObject({ harness, ...interactive, model: "native" });
    const envClient = connect({
      env: envWith({ TEST_API_KEY: "fixture-key-long" }),
      home: rig().base,
    });
    for (const result of [
      await envClient.thread_create({ harness, ...interactive }),
      await envClient.thread_send({ thread: created.thread, message: "no" }),
    ]) {
      expect(errorOf(result)).toMatchObject({ details: { reason: "env_terminal" } });
    }
    const change = await caller.thread_set_model({ thread: created.thread, model: "outside" });
    expect(errorOf(change)).toMatchObject({ code: "unsupported" });
    setCeilings(rig().base, JSON.stringify({ preset_ceiling: "auto" }));
    const capped = await caller.thread_create({ harness, ...interactive });
    expect(errorOf(capped)).toMatchObject({ code: "scope_denied" });
    const send = await caller.thread_send({ thread: created.thread, message: "no" });
    expect(errorOf(send)).toMatchObject({ code: "scope_denied" });
    expect(rig().fake()).toEqual([]);
  });
}

test("a normal Agy thread keeps its default surface even when an interactive one is present", async () => {
  const model = recorder("agy-list", "gemini-4-neon-high\tNeon");
  const caller = connect({ env: envWith(), home: rig().base, bins: { agy: model.bin } });
  const result = ok(
    await caller.thread_create({
      harness: "agy",
      permission_preset: "full-access",
      requests: "wait",
      model: "gemini-4-neon-high",
    }),
  );
  expect(result.thread.surface).toBe("default");
});
