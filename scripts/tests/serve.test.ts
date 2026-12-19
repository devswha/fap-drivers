import { afterEach, beforeEach, expect, test } from "bun:test";
import { connect, type Harness } from "../sdk.ts";
import { BACKLOG_CAP } from "../src/core/fleet/fleet-stream.ts";
import { Refusal } from "../src/core/primitives/result.ts";
import { savePointer } from "../src/device/pointers.ts";
import { serve } from "../src/faces/http.ts";
import { join } from "node:path";
import { ok, quietAll, testEnv } from "./support/client.ts";
import { fakeClock } from "./support/clock.ts";
import { makeReach } from "./support/reach.ts";
import { makeRig, type Rig } from "./support/rig.ts";

const HERE = "build-box";

let rig: Rig;
let servers: ReturnType<typeof serve>[];

beforeEach(() => {
  rig = makeRig();
  servers = [];
});

afterEach(async () => {
  await Promise.all(servers.map((server) => server.stop(true)));
  await quietAll(connect({ env: env(), home: rig.base }));
  rig.dispose();
});

const env = () => ({ ...testEnv(rig), FAP_DRIVERS_MACHINE: HERE });

const started = (options: Parameters<typeof serve>[1] = {}) => {
  const server = serve(connect({ env: env(), home: rig.base }), { port: 0, ...options });
  servers.push(server);
  return (path: string, init?: RequestInit) =>
    fetch(`http://127.0.0.1:${server.port}${path}`, init);
};

test("GET /v1/fleet answers the snapshot with this machine's threads", async () => {
  const client = connect({ env: env(), home: rig.base });
  const { thread } = ok(await client.thread_create({ harness: "echo", name: "served" })).thread;
  const get = started();

  const response = await get("/v1/fleet?machines=local");

  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({
    kind: "ok",
    machines: [{ machine: HERE, freshness: "live", nodes: 1 }],
    nodes: [{ id: `${HERE}/${thread}`, name: "served" }],
  });
});

test("the event stream opens with the snapshot as its first event", async () => {
  const get = started();
  const reading = new AbortController();

  const response = await get("/v1/fleet/events?machines=local", { signal: reading.signal });
  const reader = response.body?.getReader();
  if (reader === undefined) throw new Error("no body");
  let text = "";
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    text += new TextDecoder().decode(chunk.value);
    if (text.includes("\n\n")) break;
  }
  reading.abort();

  expect(response.headers.get("content-type")).toStartWith("text/event-stream");
  expect(text).toStartWith("id: 1\nevent: snapshot\ndata: ");
});

test("only GET is served, and an unknown node is not found", async () => {
  const get = started();

  const posted = await get("/v1/fleet", { method: "POST" });
  const missing = await get(`/v1/nodes/${HERE}/01900000-0000-7000-8000-000000000000`);

  expect(posted.status).toBe(405);
  expect(missing.status).toBe(404);
  expect(await missing.json()).toMatchObject({ kind: "error", error: { code: "not_found" } });
});

test("a node read whose fleet cannot be read answers that refusal as JSON, as /v1/fleet does", async () => {
  const client = connect({ env: env(), home: rig.base });
  const unread: Harness = {
    ...client,
    fleet: () =>
      Promise.resolve({
        kind: "error",
        error: { code: "device_unavailable", message: "The fleet was not read." },
      }),
  };
  const server = serve(unread, { port: 0 });
  servers.push(server);
  const get = (path: string) => fetch(`http://127.0.0.1:${server.port}${path}`);

  const node = await get(`/v1/nodes/${HERE}/01900000-0000-7000-8000-000000000000`);
  const fleet = await get("/v1/fleet");

  const [nodeBody, fleetBody] = [await node.text(), await fleet.text()];
  expect({ status: node.status, body: nodeBody }).toEqual({
    status: fleet.status,
    body: fleetBody,
  });
  expect(JSON.parse(nodeBody)).toEqual({
    kind: "error",
    error: { code: "device_unavailable", message: "The fleet was not read." },
  });
});

test("a host off the loopback is refused without a token", () => {
  const offLoopback = () => serve(connect({ env: env() }), { host: "0.0.0.0", port: 0 });

  expect(offLoopback).toThrow(Refusal);
  try {
    offLoopback();
  } catch (error) {
    expect(error instanceof Refusal && error.body.details).toEqual({
      reason: "serve_token_required",
    });
  }
});

test("with a token every request needs it as a bearer token", async () => {
  const get = started({ token: "s3cret" });

  const bare = await get("/v1/health");
  const wrong = await get("/v1/health", { headers: { Authorization: "Bearer nope" } });
  const right = await get("/v1/health", { headers: { Authorization: "Bearer s3cret" } });

  expect([bare.status, wrong.status, right.status]).toEqual([401, 401, 200]);
  expect(await bare.json()).toMatchObject({
    error: { code: "scope_denied", details: { reason: "bearer_required" } },
  });
  expect(await right.json()).toMatchObject({ ok: true, machine: HERE });
});

test("a local page may read the API and a stopped server listens no more", async () => {
  const server = serve(connect({ env: env(), home: rig.base }), { port: 0 });
  const url = `http://127.0.0.1:${server.port}/v1/health`;

  const local = await fetch(url, { headers: { Origin: "http://localhost:5173" } });
  const foreign = await fetch(url, { headers: { Origin: "https://example.com" } });
  await server.stop(true);

  expect(local.headers.get("access-control-allow-origin")).toBe("http://localhost:5173");
  expect(foreign.headers.get("access-control-allow-origin")).toBeNull();
  const after = await fetch(url).then(
    () => "answered",
    () => "refused",
  );
  expect(after).toBe("refused");
});

test("a tools thread is served with null for what no thread tools told", async () => {
  await savePointer(join(rig.base, "state"), {
    id: Bun.randomUUIDv7(),
    kind: "omo-threads",
    device: "local",
    harness: "omo",
    name: "kept-elsewhere",
    idempotency_key: "k-tools",
    state: "open",
    last_seen: null,
    thread: "th-7",
  });
  const get = started();

  const response = await get("/v1/fleet?machines=local");

  expect(await response.json()).toMatchObject({
    nodes: [
      {
        status: "unknown",
        freshness: "cached",
        model: null,
        cwd: null,
        turns: null,
        queued: null,
        cost_usd: null,
        tokens: null,
      },
    ],
  });
});

test("a blank token is no token: a host off the loopback is still refused", () => {
  const blank = () => serve(connect({ env: env() }), { host: "0.0.0.0", port: 0, token: "  " });

  expect(blank).toThrow(Refusal);
});

test("a node read on its own keeps the children it has on other machines", async () => {
  const reach = makeReach(rig, "ssh");
  const caller = (extra: Record<string, string> = {}) =>
    reach.client({ FAP_DRIVERS_MACHINE: HERE, FAKE_REMOTE_MACHINE: "far-box", ...extra });
  const parent = ok(await caller().thread_create({ harness: "echo", name: "lead" })).thread.thread;
  const child = ok(
    await caller({ FAP_DRIVERS_THREAD: parent })
      .device("far-box")
      .thread_create({ harness: "echo" }),
  ).thread.thread;
  const client = connect({
    env: { ...reach.env, FAP_DRIVERS_MACHINE: HERE, FAKE_REMOTE_MACHINE: "far-box" },
    home: rig.base,
  });
  const server = serve(client, { port: 0 });
  servers.push(server);

  const response = await fetch(`http://127.0.0.1:${server.port}/v1/nodes/${HERE}/${parent}`);

  expect(await response.json()).toMatchObject({ children: [`far-box/${child}`] });
  await quietAll(reach.there);
});

test("an event stream read slowly gets one resync, not the backlog", async () => {
  const time = fakeClock();
  const server = serve(connect({ env: env(), home: rig.base }), {
    port: 0,
    stream: { clock: time.clock, local_interval_ms: 1_000 },
  });
  servers.push(server);
  const response = await server.fetch(
    new Request(`http://127.0.0.1:${server.port}/v1/fleet/events?machines=local`),
  );
  const reader = response.body?.getReader();
  if (reader === undefined) throw new Error("no body");
  const frame = async () => new TextDecoder().decode((await reader.read()).value);
  const first = await frame();

  // Two refreshes while the reader takes nothing: together, not singly, past the bound.
  const half = Math.ceil((BACKLOG_CAP + 1) / 2);
  for (let refresh = 0; refresh < 2; refresh += 1) {
    for (let index = 0; index < half; index += 1) await rig.thread({ mode: "print" });
    await time.tick(1_000);
  }
  const second = await frame();
  await reader.cancel();

  expect(first).toStartWith("id: 1\nevent: snapshot\n");
  expect(second).toContain("event: resync\n");
});
