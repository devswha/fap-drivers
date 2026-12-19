import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clientOf } from "../src/connect.ts";
import { resolveSettings } from "../src/core/env-secrets/env.ts";
import type { CreateParams, Host } from "../src/driver-kit/contract.ts";
import { kit } from "../src/driver-kit/kit.ts";
import { Refusal } from "../src/core/primitives/result.ts";
import { forgetLaunch, LINEAGE_LIMIT, recordLaunch } from "../src/drivers/t3code/lineage.ts";
import { t3Surface } from "../src/drivers/t3code/surface.ts";
import { fakeT3, writeRuntime } from "./support/fake-t3-fetch.ts";
import { FAKE_T3_CLI, serveT3, type Served } from "./support/fake-t3-run.ts";
import { virtualClock } from "./support/virtual-clock.ts";

let home: string;
let stateDir: string;
let served: Served | undefined;

beforeEach(() => {
  home = mkdtempSync(join(realpathSync(tmpdir()), "t3code-guard-"));
  stateDir = join(home, "state");
  writeRuntime(home);
});

afterEach(async () => {
  await served?.stop();
  served = undefined;
  rmSync(home, { recursive: true, force: true });
});

const CAPABILITIES = {
  runtimeMode: "full-access",
  providers: [
    { providerInstanceId: "omo", models: [{ id: "anthropic/claude-haiku-5-5" }], constraints: [] },
  ],
};

const params: CreateParams = {
  cwd: "/work",
  model: "omo/anthropic/claude-haiku-5-5",
  preset: "full-access",
  add_dirs: [],
  extra_args: [],
  binary: "/bin/t3",
};

/** prepare() as a caller running inside the T3 thread `inside` (as T3 tells its agents) sees it. */
const prepareFrom = (inside: string | undefined) => {
  const t3 = fakeT3(virtualClock().clock, {
    tools: { orchestrator_capabilities: () => CAPABILITIES },
  });
  const surface = t3Surface(kit, t3.seams);
  const host: Host = {
    env: inside === undefined ? {} : { T3CODE_THREAD_ID: inside },
    home,
    which: () => undefined,
    state_dir: stateDir,
  };
  if (surface.prepare === undefined) throw new Error("the surface has no prepare");
  return surface.prepare(params, host);
};

// A chain of T3 threads each started by this harness from inside the one before: t1 from outside.
const chain = (length: number): string[] => {
  const threads = Array.from({ length }, (_, at) => `mcp:t${at + 1}`);
  threads.forEach((thread, at) => {
    const parent = threads[at - 1];
    recordLaunch(stateDir, thread, parent === undefined ? {} : { T3CODE_THREAD_ID: parent });
  });
  return threads;
};

test("a create from a T3 thread at the limit of t3code hops is refused by name", async () => {
  const threads = chain(LINEAGE_LIMIT);

  const refused = await prepareFrom(threads.at(-1)).catch((error: unknown) => error);

  expect(refused).toBeInstanceOf(Refusal);
  expect(refused instanceof Refusal ? refused.body : undefined).toMatchObject({
    code: "unsupported",
    details: { reason: "lineage_too_deep", hops: LINEAGE_LIMIT, limit: LINEAGE_LIMIT },
  });
});

test("a create refused at the limit starts nothing on the T3 server, and one hop short starts one thread", async () => {
  const threads = chain(LINEAGE_LIMIT);
  const base = join(home, "served");
  for (const dir of ["skills", "memory"]) mkdirSync(join(base, dir), { recursive: true });
  served = await serveT3(base);
  const standIn = served;
  // The SDK as an agent running in the T3 thread `inside` holds it.
  const clientFrom = (inside: string | undefined) => {
    const env = {
      ...process.env,
      ...standIn.env,
      FAP_DRIVERS_STATE: stateDir,
      FAP_DRIVERS_WORKSPACE: base,
      FAP_DRIVERS_SKILL_ROOTS: join(base, "skills"),
      FAP_DRIVERS_MEMORY_ROOT: join(base, "memory"),
      T3CODE_THREAD_ID: inside,
    };
    const bins = { t3code: FAKE_T3_CLI };
    return clientOf({
      ...resolveSettings({ env, handed_env: {}, home: base, bins }),
      env_given: false,
    });
  };
  const ping = { harness: "t3code", prompt: "ping", cwd: base };
  // What the stand-in server saw start: launches, and messages handed to a run.
  const started = (): number[] =>
    ["launch", "stdin"].map((kind) => standIn.facts().filter((fact) => fact.kind === kind).length);

  const refused = await clientFrom(threads.at(-1)).thread_create(ping);

  expect(refused).toMatchObject({
    kind: "error",
    error: { code: "unsupported", details: { reason: "lineage_too_deep", hops: LINEAGE_LIMIT } },
  });
  // No thread was kept either, so no runner exists that could launch one later.
  const kept = join(stateDir, "threads");
  expect(existsSync(kept) ? readdirSync(kept) : []).toEqual([]);
  expect(started()).toEqual([0, 0]);

  const within = clientFrom(threads.at(-2));
  const made = await within.thread_create(ping);

  if (made.kind !== "ok") throw new Error(`${made.error.code}: ${made.error.message}`);
  const read = await within.thread_read({ thread: made.thread.thread, wait_ms: 60_000 });
  expect(read.kind === "ok" ? read.turn?.response : read.error.message).toBe("echo: ping");
  expect(started()).toEqual([1, 1]);
  await within.thread_close({ thread: made.thread.thread });
}, 120_000);

test("one hop short of the limit, from a person's own T3 thread, or from outside T3, a create goes on", async () => {
  const threads = chain(LINEAGE_LIMIT - 1);

  for (const inside of [threads.at(-1), "mcp:a-person-started-this-one", undefined]) {
    expect(await prepareFrom(inside)).toEqual({ cwd_local: true });
  }
});

test("a closed thread's lineage is forgotten, so its record never outlives it", async () => {
  const threads = chain(LINEAGE_LIMIT);
  const last = threads.at(-1) ?? "";

  forgetLaunch(stateDir, last);

  expect(await prepareFrom(last)).toEqual({ cwd_local: true });
});
