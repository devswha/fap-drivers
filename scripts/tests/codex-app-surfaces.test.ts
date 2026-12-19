import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isRecord } from "../src/core/disk/files.ts";
import type { CreateParams, Host, ThreadContext } from "../src/driver-kit/contract.ts";
import { kit } from "../src/driver-kit/kit.ts";
import type { Frame } from "../src/driver-kit/specs.ts";
import { controlSocket } from "../src/drivers/codex-app/client.ts";
import { appServerSurfaces } from "../src/drivers/codex-app/surfaces.ts";
import { driver as codexDriver } from "../src/drivers/codex.ts";
import { appears } from "./support/fake-codex-app-wire.ts";
import { socketFixture } from "./support/socket-fixture.ts";

const FAKE = join(import.meta.dir, "support", "fake-codex-app-server.ts");
const EXEC_FAKE = join(import.meta.dir, "support", "fake-codex.ts");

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
  env: { ...process.env, HOME: base, CODEX_HOME: codexHome, ...extra },
  home: base,
  state_dir: join(base, "state"),
  which: (binary) => (binary === "codex" ? FAKE : undefined),
});

const params = (extra_args: readonly string[]): CreateParams => ({
  cwd: base,
  preset: "full-access",
  add_dirs: [],
  extra_args,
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

const facts = (record: string, kind: string): number =>
  readFileSync(record, "utf8")
    .split("\n")
    .filter((line) => line.includes(`"kind":"${kind}"`)).length;

const need = <T>(value: T | undefined): T => {
  if (value === undefined) throw new Error("the surface lacks a hook this test calls");
  return value;
};

// A rejection as a value, so a test can look at what was refused.
const refusal = (pending: Promise<unknown>): Promise<unknown> =>
  pending.then(
    () => undefined,
    (error: unknown) => error,
  );

const surfaces = appServerSurfaces(kit);
const attach = need(surfaces[0]);
const own = need(surfaces[1]);

test("codex offers its surfaces richest first, keeping the interactive terminal last", () => {
  expect(codexDriver(kit).surfaces?.map((surface) => surface.id)).toEqual([
    "app-server",
    "app-server-own",
    "exec",
    "terminal",
    "terminal-interactive",
  ]);
});

test("an owned server takes config overrides and feature switches, and nothing that changes what it is", async () => {
  const host = hostWith(join(base, "own"));

  expect(
    await need(own.prepare)(params(["-c", "model=x", "--enable=f", "--strict-config"]), host),
  ).toEqual({ cwd_local: true });
  for (const args of [["daemon", "start"], ["--listen", "unix:///tmp/x"], ["proxy"], ["-c"]]) {
    expect(await refusal(need(own.prepare)(params(args), host))).toMatchObject({
      body: { code: "invalid_arguments" },
    });
  }
  expect(await refusal(need(attach.prepare)(params(["-c", "x=1"]), host))).toMatchObject({
    body: { code: "invalid_arguments" },
  });
});

test("a codex without the app-server subcommand is skipped at create with its own text", async () => {
  const usable = await need(own.usable)(hostWith(join(base, "old")), EXEC_FAKE, {
    env_given: false,
  });

  expect(usable).toMatchObject({ ok: false, reason: "handshake_failed" });
  expect("next_action" in usable ? usable.next_action : "").toContain("unrecognized subcommand");
});

test("a binary is probed once, even by checks that overlap; later checks read the kept answer", async () => {
  const record = join(base, "facts.ndjson");
  const host = hostWith(join(base, "own"), { HARNESS_KIT_RECORD: record });

  const overlapping = await Promise.all(
    [1, 2].map(() => need(own.usable)(host, FAKE, { env_given: false })),
  );
  const counted = facts(record, "probe");
  const later = await need(own.usable)(host, FAKE, { env_given: false });

  expect([...overlapping, later]).toEqual([{ ok: true }, { ok: true }, { ok: true }]);
  expect([counted, facts(record, "probe")]).toEqual([1, 1]);
});

test("a binary that is not on disk is not located, not an error", async () => {
  const usable = await need(own.usable)(
    hostWith(join(base, "own")),
    join(base, "missing", "codex"),
    {
      env_given: false,
    },
  );

  expect(usable).toMatchObject({ ok: false, reason: "not_located" });
});

test("the model list is read to its last page, and a cursor handed back twice is refused", async () => {
  const pages = (repeat: boolean) => (frame: Frame) => {
    if (frame["method"] === "initialize") return { id: frame["id"], result: { userAgent: "x" } };
    if (frame["method"] !== "model/list") return undefined;
    const later = isRecord(frame["params"]) && frame["params"]["cursor"] !== undefined;
    const data = [{ id: later ? "second" : "first" }];
    return { id: frame["id"], result: { data, nextCursor: later && !repeat ? null : "c1" } };
  };
  serve(join(base, "paged"), pages(false));
  serve(join(base, "looping"), pages(true));

  const listed = await need(attach.models)(hostWith(join(base, "paged")), FAKE);

  expect(listed?.map((model) => model.id)).toEqual(["first", "second"]);
  expect(
    String(await refusal(need(attach.models)(hostWith(join(base, "looping")), FAKE))),
  ).toContain("repeated");
});

test("a running server is usable, and lists models and the account over its socket", async () => {
  const home = join(base, "running");
  await listenFake(home);
  const host = hostWith(home);

  expect(await need(attach.usable)(host, FAKE, { env_given: false })).toEqual({ ok: true });
  expect(await need(attach.account)(host, FAKE)).toEqual({ signed_in: true, kind: "api_key" });
  expect((await need(attach.models)(host, FAKE))?.map((model) => model.id)).toContain(
    "gpt-6-astra",
  );
});

test("an own server lists models with their reasoning levels and forks a thread into a new one", async () => {
  const host = hostWith(join(base, "own"));
  const models = await need(own.models)(host, FAKE);
  const thread: ThreadContext = {
    thread: "t",
    binary: FAKE,
    cwd: base,
    model: "",
    preset: "full-access",
    add_dirs: [],
    extra_args: [],
    session: { id: "source-thread" },
    env: host.env,
    hide: [],
  };

  const forked = await need(own.fork)(thread, host);

  expect(models?.find((model) => model.id === "gpt-6-astra")?.reasoning).toEqual(
    expect.arrayContaining(["low", "medium", "high"]),
  );
  expect(forked?.id).toBeString();
  expect(forked?.id).not.toBe("source-thread");
});

test("two binaries probed into one state folder keep an answer each", async () => {
  const copy = join(base, "codex-copy");
  writeFileSync(copy, readFileSync(FAKE));
  chmodSync(copy, 0o755);
  const host = hostWith(join(base, "own"));

  await Promise.all(
    [FAKE, copy].map((binary) => need(own.usable)(host, binary, { env_given: false })),
  );
  const kept = readdirSync(join(base, "state", "probes", "codex-app-server"));

  expect(kept.filter((name) => name.endsWith(".json"))).toHaveLength(2);
});

test("two processes checking one binary at once share a single handshake", async () => {
  const record = join(base, "facts.ndjson");
  const script = `
    const { appServerSurfaces } = await import(${JSON.stringify(join(import.meta.dir, "..", "src", "drivers", "codex-app", "surfaces.ts"))});
    const { kit } = await import(${JSON.stringify(join(import.meta.dir, "..", "src", "driver-kit", "kit.ts"))});
    const host = {
      env: { ...process.env, CODEX_HOME: ${JSON.stringify(join(base, "own"))}, HARNESS_KIT_RECORD: ${JSON.stringify(record)} },
      home: ${JSON.stringify(base)},
      state_dir: ${JSON.stringify(join(base, "state"))},
      which: () => undefined,
    };
    console.log(JSON.stringify(await appServerSurfaces(kit)[1].usable(host, ${JSON.stringify(FAKE)}, { env_given: false })));
  `;
  const checks = [1, 2].map(async () => {
    const child = Bun.spawn([process.execPath, "-e", script], {
      stdout: "pipe",
      stderr: "inherit",
    });
    const [out] = await Promise.all([new Response(child.stdout).text(), child.exited]);
    const answer: unknown = JSON.parse(out.trim());
    return answer;
  });

  const answers = await Promise.all(checks);

  expect(answers).toEqual([{ ok: true }, { ok: true }]);
  expect(facts(record, "probe")).toBe(1);
});
