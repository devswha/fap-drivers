import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { ThreadId } from "../src/core/primitives/ids.ts";
import { threadPath } from "../src/core/thread-store/store.ts";
import { controlSocket } from "../src/drivers/codex-app/client.ts";
import { appears } from "./support/fake-codex-app-wire.ts";
import { ok, quietAll } from "./support/client.ts";
import { makeReach, type Reach } from "./support/reach.ts";
import { makeRig, type Rig } from "./support/rig.ts";

const SDK = join(import.meta.dir, "..", "sdk.ts");
const CLIENT = join(import.meta.dir, "support", "client.ts");
const FAKE = join(import.meta.dir, "support", "fake-codex-app-server.ts");

let rig: Rig;
let reach: Reach;
let server: ReturnType<typeof Bun.spawn> | undefined;
let farEnv: Record<string, string>;
let codexPath: string;

beforeEach(async () => {
  rig = makeRig();
  reach = makeReach(rig, "ssh");
  const bin = join(rig.base, "codex-bin");
  mkdirSync(bin, { recursive: true });
  symlinkSync(FAKE, join(bin, "codex"));
  codexPath = `${bin}:${reach.env["PATH"]}`;
  farEnv = {
    ...reach.env,
    PATH: codexPath,
    HOME: reach.far,
    FAP_DRIVERS_STATE: join(reach.far, ".local", "state", "fap-drivers"),
    FAP_DRIVERS_WORKSPACE: reach.far,
    HARNESS_KIT_RECORD: join(rig.base, "server-facts.ndjson"),
  };
  const socket = controlSocket({}, reach.far);
  mkdirSync(dirname(socket), { recursive: true });
  server = Bun.spawn([process.execPath, FAKE, "--listen", `unix://${socket}`], {
    env: farEnv,
    stdout: "ignore",
    stderr: "inherit",
  });
  await appears(socket, server.exited);
});

afterEach(async () => {
  rig.release();
  await quietAll(reach.there);
  server?.kill();
  await server?.exited;
  rig.dispose();
});

const connections = (): number =>
  existsSync(farEnv["HARNESS_KIT_RECORD"] ?? "")
    ? readFileSync(farEnv["HARNESS_KIT_RECORD"] ?? "", "utf8")
        .split("\n")
        .filter((line) => line.includes('"kind":"connect"')).length
    : 0;

// A caller on the other machine that hands connect() no env: the shared server is its to use.
const farThread = async (): Promise<string> => {
  const script = `
    const { connect } = await import(${JSON.stringify(SDK)});
    const { quiet } = await import(${JSON.stringify(CLIENT)});
    const client = connect();
    const created = await client.thread_create({ harness: "codex", prompt: "a" });
    await quiet(client, created.thread.thread);
    console.log(JSON.stringify([created.thread.thread, created.thread.surface]));
  `;
  const child = Bun.spawn([process.execPath, "-e", script], {
    env: farEnv,
    stdout: "pipe",
    stderr: "inherit",
  });
  const [out] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  const parsed: unknown = JSON.parse(out.trim());
  const [thread, surface] = Array.isArray(parsed) ? parsed.map(String) : [];
  expect(surface).toBe("app-server");
  return thread ?? "";
};

test("a create forwarded with the caller's env skips the device's shared server", async () => {
  const there = reach.client({ PATH: codexPath }).device("far-box");

  const created = ok(await there.thread_create({ harness: "codex" }));

  expect(created.thread).toMatchObject({ surface: "app-server-own" });
  expect(connections()).toBe(0);
});

test("a send forwarded with the caller's env to a thread on the device's shared server is refused", async () => {
  const thread = await farThread();
  const turns = join(threadPath(farEnv["FAP_DRIVERS_STATE"] ?? "", ThreadId(thread)), "turns");
  const before = [connections(), readdirSync(turns).length];

  const sent = await reach
    .client({ PATH: codexPath })
    .device("far-box")
    .thread_send({ thread, message: "b" });

  expect(sent).toMatchObject({ kind: "error", error: { code: "unsupported" } });
  expect(JSON.stringify(sent)).toContain("env_not_shared");
  expect(before[0]).toBeGreaterThan(0);
  expect([connections(), readdirSync(turns).length]).toEqual(before);
});
