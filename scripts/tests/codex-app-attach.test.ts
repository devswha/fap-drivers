import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { connect } from "../sdk.ts";
import { ThreadId } from "../src/core/primitives/ids.ts";
import { threadPath } from "../src/core/thread-store/store.ts";
import { controlSocket } from "../src/drivers/codex-app/client.ts";
import { appears } from "./support/fake-codex-app-wire.ts";
import { socketFixture } from "./support/socket-fixture.ts";

const SDK = join(import.meta.dir, "..", "sdk.ts");
const CLIENT = join(import.meta.dir, "support", "client.ts");
const FAKE = join(import.meta.dir, "support", "fake-codex-app-server.ts");

let base: string;
let env: Record<string, string>;
let server: ReturnType<typeof Bun.spawn> | undefined;

beforeEach(async () => {
  base = socketFixture();
  const bin = join(base, "bin");
  const codexHome = join(base, "codex-home");
  for (const dir of [
    bin,
    join(base, "home"),
    join(base, "state"),
    join(codexHome, "app-server-control"),
  ]) {
    mkdirSync(dir, { recursive: true });
  }
  symlinkSync(FAKE, join(bin, "codex"));
  env = {
    PATH: `${bin}:${process.env["PATH"] ?? "/usr/bin:/bin"}`,
    HOME: join(base, "home"),
    CODEX_HOME: codexHome,
    FAP_DRIVERS_STATE: join(base, "state"),
    FAP_DRIVERS_WORKSPACE: base,
    FAP_DRIVERS_SKILL_ROOTS: join(base, "home"),
    FAP_DRIVERS_MEMORY_ROOT: join(base, "home"),
    PI_SESSION_ID: "",
    PI_SESSION_FILE: "",
    HARNESS_KIT_RECORD: join(base, "server-facts.ndjson"),
  };
  const socket = controlSocket(env, env["HOME"] ?? base);
  server = Bun.spawn([process.execPath, FAKE, "--listen", `unix://${socket}`], {
    env,
    stdout: "ignore",
    stderr: "inherit",
  });
  await appears(socket, server.exited);
});

afterEach(async () => {
  server?.kill();
  await server?.exited;
  rmSync(base, { recursive: true, force: true });
});

// The caller's own process: its environment is its own, so it hands nothing to connect().
const publicClient = async (body: string): Promise<unknown> => {
  const script = `
    const { connect } = await import(${JSON.stringify(SDK)});
    const { quiet } = await import(${JSON.stringify(CLIENT)});
    const client = connect();
    ${body}
  `;
  const child = Bun.spawn([process.execPath, "-e", script], {
    env,
    stdout: "pipe",
    stderr: "inherit",
  });
  const [out] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  return JSON.parse(out.trim());
};

const connections = async (): Promise<number> =>
  (await Bun.file(env["HARNESS_KIT_RECORD"] ?? "").text())
    .split("\n")
    .filter((line) => line.includes('"kind":"connect"')).length;

const serverFacts = async (): Promise<number> =>
  (await Bun.file(env["HARNESS_KIT_RECORD"] ?? "").text()).split("\n").filter((line) => line !== "")
    .length;

test("a client that brings no env attaches to the running server", async () => {
  const surface = await publicClient(`
    const created = await client.thread_create({ harness: "codex" });
    console.log(JSON.stringify(created.kind === "ok" ? created.thread.surface : created));
  `);

  expect(surface).toBe("app-server");
});

test("a client made with its own env is refused a thread on the shared server and reaches nothing there", async () => {
  const thread = await publicClient(`
    const created = await client.thread_create({ harness: "codex", prompt: "a" });
    await quiet(client, created.thread.thread);
    console.log(JSON.stringify(created.thread.thread));
  `);
  const turns = join(threadPath(env["FAP_DRIVERS_STATE"] ?? "", ThreadId(String(thread))), "turns");
  const before = [await connections(), await serverFacts(), readdirSync(turns).length];

  const sent = await connect({ env, home: env["HOME"] ?? base }).thread_send({
    thread: String(thread),
    message: "b",
  });

  expect(sent).toMatchObject({ kind: "error", error: { code: "unsupported" } });
  expect(JSON.stringify(sent)).toContain("env_not_shared");
  expect(before[0]).toBeGreaterThan(0);
  expect([await connections(), await serverFacts(), readdirSync(turns).length]).toEqual(before);
});

test("a client made with its own env never attaches, and starts a server of its own", async () => {
  const created = await connect({ env, home: env["HOME"] ?? base }).thread_create({
    harness: "codex",
  });

  expect(created.kind === "ok" ? created.thread.surface : created).toBe("app-server-own");
});
