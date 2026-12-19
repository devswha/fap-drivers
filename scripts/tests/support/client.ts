import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { connect, type Harness, type Result } from "../../sdk.ts";
import { KIT_ENV } from "../../src/conformance/protocol.ts";
import { waitForFile } from "../../src/core/disk/files.ts";
import { RESCAN_MS, systemWatching, watchPaths } from "../../src/core/disk/tail.ts";
import { SWITCHES, type Rig } from "./rig.ts";

const ECHO_DRIVER = join(import.meta.dir, "echo-driver.ts");

export const WAIT_MS = 15_000;
const SWITCH_SET: ReadonlySet<string> = new Set(SWITCHES);

// A driver folder holds only driver files, because the registry imports every .ts file in it.
// `listed` is the echo driver claiming a model list, for the calls that read one; `unlocated`
// finds no binary of its own, so only a caller's `bins` can run it; `relayed` is placed on a
// relay and its prepare resolves a device name to an id, as a relay driver does.
const writeDrivers = (base: string): string => {
  const dir = join(base, "drivers");
  mkdirSync(dir, { recursive: true });
  const echo = JSON.stringify(ECHO_DRIVER);
  writeFileSync(join(dir, "echo.ts"), `export { driver } from ${echo};\n`);
  writeFileSync(
    join(dir, "listed.ts"),
    [
      `import { driver as echo } from ${echo};`,
      "export const driver = (kit) => {",
      "  const base = echo(kit);",
      "  const capabilities = { ...base.capabilities, models: 'listed' };",
      "  const models = async () => [{ id: 'm1' }, { id: 'm2' }];",
      "  return { ...base, id: 'listed', capabilities, models };",
      "};",
    ].join("\n"),
  );
  writeFileSync(
    join(dir, "unlocated.ts"),
    [
      `import { driver as echo } from ${echo};`,
      "export const driver = (kit) => ({ ...echo(kit), id: 'unlocated', locate: () => undefined });",
    ].join("\n"),
  );
  writeFileSync(
    join(dir, "relayed.ts"),
    [
      `import { driver as echo } from ${echo};`,
      "export const driver = (kit) => {",
      "  const base = echo(kit);",
      "  const capabilities = { ...base.capabilities, placement: 'relay' };",
      "  const prepare = async (params) => ({ cwd_local: true, device: `id-${params.device}` });",
      "  return { ...base, id: 'relayed', capabilities, prepare };",
      "};",
    ].join("\n"),
  );
  return dir;
};

// No test may reach a real harness, the account relay or another machine. The names the
// built-in drivers and the reach look up therefore resolve, ahead of the real PATH, to stand-ins
// that fail at once; a test that needs one of them answers puts its own ahead of these.
const STAND_INS = ["agy", "claude", "codex", "fx", "omp", "omo", "senpi", "pi", "hc", "ssh"];

const writeStandIns = (base: string): string => {
  const dir = join(base, "stand-ins");
  mkdirSync(dir, { recursive: true });
  for (const name of STAND_INS) {
    writeFileSync(join(dir, name), "#!/bin/sh\nexit 1\n");
    chmodSync(join(dir, name), 0o755);
  }
  return dir;
};

/** The environment a CLI child and a runner see: this test's state, drivers and switches. */
export const testEnv = (rig: Rig): Record<string, string> => ({
  ...Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] =>
        // The omo running the tests names its own SDK; kit switches come only from this rig's env.
        entry[1] !== undefined && entry[0] !== "OMO_SDK_ROOT" && !SWITCH_SET.has(entry[0]),
    ),
  ),
  ...rig.env,
  PATH: `${writeStandIns(rig.base)}:${process.env["PATH"] ?? ""}`,
  HOME: rig.base,
  FAP_DRIVERS_STATE: join(rig.base, "state"),
  FAP_DRIVERS_WORKSPACE: rig.base,
  FAP_DRIVERS_PATH: writeDrivers(rig.base),
  FAP_DRIVERS_SKILL_ROOTS: join(rig.base, "skills"),
  FAP_DRIVERS_MEMORY_ROOT: join(rig.base, "memory"),
  PI_SESSION_ID: "",
  PI_SESSION_FILE: "",
  // The creator a test sees is the one it sets, never the session or terminal running the tests.
  FAP_DRIVERS_THREAD: "",
  HC_TERMINAL_ID: "",
});

export const clientFor = (rig: Rig): Harness => {
  // Arm a released hold on this rig even if an earlier undisposed rig leaked switches into
  // process.env: rig.hold() overwrites both rig.env and process.env with this rig's hold file.
  if (rig.env[KIT_ENV.mode] === undefined) {
    rig.hold();
    rig.release();
  }
  return connect({ env: testEnv(rig), home: rig.base });
};

export const ok = <T>(result: Result<T>): T => {
  if (result.kind === "ok") return result;
  throw new Error(`expected ok, got ${result.error.code}: ${result.error.message}`);
};

/** An answer as a test compares it: a refusal's code and the reason its details give, or `ok`. */
export const refusal = (result: Result<object>) =>
  result.kind === "error"
    ? { code: result.error.code, reason: result.error.details?.["reason"] }
    : { code: result.kind };

/** Resolves once no runner holds the thread, after every event it wrote, or once `signal` fires. */
export const quiet = async (
  client: Harness,
  thread: string,
  signal?: AbortSignal,
): Promise<string[]> => {
  const kinds: string[] = [];
  const stops = signal === undefined ? {} : { signal };
  for await (const event of client.events({
    thread,
    until_idle: true,
    all_scope: true,
    ...stops,
  })) {
    kinds.push(event.kind);
  }
  return kinds;
};

/**
 * Waits on filesystem events for `path`, failing immediately if `resultPath` appears first.
 */
export const waitForHeld = async (
  path: string,
  resultPath: string,
  timeoutMs = 45_000,
): Promise<boolean> => {
  const started = Date.now();
  if (existsSync(path)) return true;
  const failIfEnded = (): void => {
    if (!existsSync(resultPath)) return;
    throw new Error(`turn ended before ${path} appeared: ${readFileSync(resultPath, "utf8")}`);
  };
  failIfEnded();
  const parent = dirname(path);
  if (!existsSync(parent) && !(await waitForFile(parent, timeoutMs))) return false;
  const deadline = started + timeoutMs;
  const resultDir = existsSync(dirname(resultPath))
    ? dirname(resultPath)
    : dirname(dirname(resultPath));
  const changes = watchPaths([parent, resultDir], RESCAN_MS);
  try {
    for (;;) {
      if (existsSync(path)) return true;
      failIfEnded();
      const left = deadline - Date.now();
      if (left <= 0) return false;
      const budget = new AbortController();
      await Promise.race([changes.next(), systemWatching.after(left, budget.signal)]);
      budget.abort();
    }
  } finally {
    changes.close();
  }
};

export const quietAllWith = async (client: Harness, signal?: AbortSignal): Promise<void> => {
  const listed = await client.thread_list({
    all_scope: true,
    state: ["running", "idle", "archived"],
  });
  if (listed.kind !== "ok") return;
  const active = listed.threads.filter(
    (row) => !("stale" in row && row.stale) && (!("state" in row) || row.state === "open"),
  );
  await Promise.all(active.map(({ thread }) => quiet(client, thread, signal)));
};

export const quietAll = async (client: Harness): Promise<void> => {
  await quietAllWith(client);
};
