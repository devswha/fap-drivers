import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isRecord } from "../src/core/disk/files.ts";
import type { Host } from "../src/driver-kit/contract.ts";
import { kit } from "../src/driver-kit/kit.ts";
import type { Frame } from "../src/driver-kit/specs.ts";
import { controlSocket } from "../src/drivers/codex-app/client.ts";
import { appServerSurfaces } from "../src/drivers/codex-app/surfaces.ts";
import { appears } from "./support/fake-codex-app-wire.ts";
import { socketFixture } from "./support/socket-fixture.ts";
import { manualClock } from "./support/scripted-rpc.ts";

const FAKE = join(import.meta.dir, "support", "fake-codex-app-server.ts");

let base: string;
let servers: { stop: () => void }[];
const killed: Promise<unknown>[] = [];

beforeEach(() => {
  base = socketFixture();
  servers = [];
});

afterEach(async () => {
  for (const server of servers) server.stop();
  await Promise.all(killed.splice(0));
  rmSync(base, { recursive: true, force: true });
});

const hostWith = (codexHome: string, extra: Record<string, string> = {}): Host => ({
  env: { ...process.env, CODEX_HOME: codexHome, ...extra },
  home: base,
  state_dir: join(base, "state"),
  which: (binary) => (binary === "codex" ? FAKE : undefined),
});

// A server on the control socket that `answer` speaks for, as a running app server would.
const serve = (codexHome: string, answer: (frame: Frame) => Frame | undefined): void => {
  const socket = controlSocket({ CODEX_HOME: codexHome }, base);
  mkdirSync(join(codexHome, "app-server-control"), { recursive: true });
  const server = Bun.serve({
    unix: socket,
    fetch: (request, bun) =>
      bun.upgrade(request) ? undefined : new Response("no", { status: 426 }),
    websocket: {
      message: (ws, message) => {
        const frame: unknown = JSON.parse(String(message));
        const reply = isRecord(frame) ? answer(frame) : undefined;
        if (reply !== undefined) ws.send(JSON.stringify(reply));
      },
    },
  });
  servers.push({ stop: () => void server.stop(true) });
};

const listenFake = async (codexHome: string): Promise<void> => {
  const socket = controlSocket({ CODEX_HOME: codexHome }, base);
  mkdirSync(join(codexHome, "app-server-control"), { recursive: true });
  const child = Bun.spawn([process.execPath, FAKE, "--listen", `unix://${socket}`], {
    env: { ...process.env, CODEX_HOME: codexHome },
    stdout: "ignore",
    stderr: "inherit",
  });
  servers.push({ stop: () => child.kill("SIGKILL") });
  killed.push(child.exited);
  await appears(socket, child.exited);
};

const need = <T>(value: T | undefined): T => {
  if (value === undefined) throw new Error("the surface lacks a hook this test calls");
  return value;
};

const surfaces = appServerSurfaces(kit);
const attach = need(surfaces[0]);

test("attaching is refused for a client that brought its own env, before any socket is touched", async () => {
  const usable = await need(attach.usable)(hostWith(join(base, "none")), FAKE, { env_given: true });

  expect(usable).toMatchObject({ ok: false, reason: "env_not_shared" });
});

test("attaching with no server on the control socket is refused no_running_server", async () => {
  const usable = await need(attach.usable)(hostWith(join(base, "none")), FAKE, {
    env_given: false,
  });

  expect(usable).toMatchObject({ ok: false, reason: "no_running_server" });
});

test("a server that refuses initialize, or answers it without a result, is unusable with that text", async () => {
  serve(join(base, "old"), (frame) => ({
    id: frame["id"],
    error: { code: -32600, message: "unknown client version" },
  }));
  serve(join(base, "empty"), (frame) => ({ id: frame["id"] }));

  const refused = await need(attach.usable)(hostWith(join(base, "old")), FAKE, {
    env_given: false,
  });
  const empty = await need(attach.usable)(hostWith(join(base, "empty")), FAKE, {
    env_given: false,
  });

  expect(refused).toMatchObject({ ok: false, reason: "handshake_failed" });
  expect("next_action" in refused ? refused.next_action : "").toContain("unknown client version");
  expect("next_action" in empty ? empty.next_action : "").toContain("without a result");
});

test("a server that never answers initialize is unusable once the handshake deadline passes", async () => {
  serve(join(base, "silent"), () => undefined);
  const time = manualClock();
  const silent = need(appServerSurfaces(kit, time.clock)[0]);

  const checking = need(silent.usable)(hostWith(join(base, "silent")), FAKE, { env_given: false });
  await time.slept;
  time.advance();

  expect(await checking).toMatchObject({ ok: false, reason: "handshake_failed" });
});

test("a control socket left behind with nothing listening is no running server", async () => {
  const home = join(base, "stale");
  const socket = controlSocket({ CODEX_HOME: home }, base);
  await listenFake(home);
  // Killed outright, a server leaves its socket file with nothing behind it.
  for (const server of servers.splice(0)) server.stop();
  await Promise.all(killed.splice(0));

  const usable = await need(attach.usable)(hostWith(home), FAKE, { env_given: false });

  expect(existsSync(socket)).toBe(true);
  expect(usable).toMatchObject({ ok: false, reason: "no_running_server" });
});

test("a socket path the WebSocket cannot even open fails the check and leaves no deadline armed", async () => {
  const signals: AbortSignal[] = [];
  const clock = {
    sleep: (_ms: number, signal: AbortSignal) => {
      signals.push(signal);
      return new Promise<void>(() => undefined);
    },
  };
  const silent = need(appServerSurfaces(kit, clock)[0]);
  const home = join(base, "odd#path");
  mkdirSync(join(home, "app-server-control"), { recursive: true });
  writeFileSync(controlSocket({ CODEX_HOME: home }, base), "");

  const usable = await silent.usable?.(hostWith(home), FAKE, { env_given: false });

  expect(usable?.ok).toBe(false);
  expect(signals.map((signal) => signal.aborted)).toEqual(signals.map(() => true));
});

test("a server that refuses the upgrade is a failed handshake, told from that one connection", async () => {
  const home = join(base, "refusing");
  const socket = controlSocket({ CODEX_HOME: home }, base);
  mkdirSync(join(home, "app-server-control"), { recursive: true });
  let accepted = 0;
  const server = Bun.listen({
    unix: socket,
    socket: {
      open: () => {
        accepted += 1;
      },
      data: (connection) => {
        connection.end("HTTP/1.1 403 Forbidden\r\ncontent-length: 0\r\nconnection: close\r\n\r\n");
      },
    },
  });
  servers.push({ stop: () => server.stop(true) });

  const usable = await need(attach.usable)(hostWith(home), FAKE, { env_given: false });

  expect(usable).toMatchObject({ ok: false, reason: "handshake_failed" });
  expect("next_action" in usable ? usable.next_action : "").toContain("403");
  expect(accepted).toBe(1);
});
