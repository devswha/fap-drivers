import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { mkdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import type { Transport } from "../src/device/reach.ts";
import type { PipeProvider } from "../src/link/pipe.ts";

// Which route a call to another machine takes (link/select.ts), branch by branch, over the
// stand-in reach (support/fake-reach.sh logs a pipe opened to `link serve` as `link`, every
// per-call command as its own kind) and the fault pipe. The device "cut-box" is reached over a
// fault pipe this file hands the selection; every other device over its real providers.

const providers = await import("../src/link/providers.ts");
const pipeProvider = providers.pipeProvider;
let faulty: PipeProvider | undefined;
await mock.module("../src/link/providers.ts", () => ({
  ...providers,
  pipeProvider: (...args: Parameters<typeof pipeProvider>) =>
    args[1] === "cut-box" && faulty !== undefined ? Promise.resolve(faulty) : pipeProvider(...args),
}));
const { linkTo } = await import("../src/link/link.ts");
const { closeLinks } = await import("../src/link/select.ts");
const { recordOf } = await import("../src/link/record.ts");
const { ok, quietAll, refusal, testEnv } = await import("./support/client.ts");
const { callOf, pipePair } = await import("./support/fault-pipe.ts");
const { answer, framesOn } = await import("./support/link-kit/by-hand.ts");
const { helloBody } = await import("./support/link-kit/kit.ts");
const { farSkill, standInCommand, withoutLinkServe, writeLinks } =
  await import("./support/old-skill.ts");
const { CHOOSING, makeReach, pipeOpens, routeStarts } = await import("./support/reach.ts");
const { makeRig } = await import("./support/rig.ts");

const CLI = join(import.meta.dir, "..", "cli.ts");

let rig: ReturnType<typeof makeRig>;
let reach: ReturnType<typeof makeReach> | undefined;
beforeEach(() => {
  rig = makeRig();
});
afterEach(async () => {
  faulty = undefined;
  await closeLinks();
  rig.release();
  if (reach !== undefined) await quietAll(reach.there);
  reach = undefined;
  rig.dispose();
});

const over = (transport: Transport) => {
  reach = makeReach(rig, transport);
  return reach;
};
// The starts of the reach a test made with over(); none before it did.
const kinds = (): string[] => (reach === undefined ? [] : routeStarts(reach));
const opens = (): number => (reach === undefined ? 0 : pipeOpens(reach));

test("over ssh, a device's create, send and events ride one pipe to link serve", async () => {
  const client = over("ssh").client(CHOOSING);
  const made = ok(
    await client.device("far-box").thread_create({ harness: "echo", name: "piped", prompt: "a" }),
  );
  ok(await client.thread_send({ thread: made.thread.thread, message: "b" }));
  const events = await Array.fromAsync(
    client.events({ thread: made.thread.thread, all_scope: true, replay: true, until_idle: true }),
  );

  expect({
    starts: kinds(),
    ended: events.filter((event) => event.kind === "turn_ended").length,
    route: (await recordOf(client.settings.stateDir, "far-box"))?.route?.kind,
  }).toEqual({ starts: ["link"], ended: 2, route: "pipe" });
});

test("a closed client's next call is answered over a pipe opened afresh, not link_closed", async () => {
  const client = over("ssh").client(CHOOSING);
  ok(await client.device("far-box").thread_list({}));

  await client.close();
  const next = await client.device("far-box").thread_list({});

  expect({ next: next.kind, starts: kinds() }).toEqual({ next: "ok", starts: ["link", "link"] });
});

test("over herdr-core, a device stays on the per-call route", async () => {
  const client = over("hc").client(CHOOSING);

  ok(await client.device("far-box").thread_list({}));

  expect(kinds()).toEqual(["call", "call"]);
});

test("over herdr-core, the record says the per-call route once its first call confirmed the machine", async () => {
  const client = over("hc").client(CHOOSING);

  ok(await client.device("far-box").thread_list({}));

  expect((await recordOf(client.settings.stateDir, "far-box"))?.route).toEqual({
    kind: "exec",
    via: "hc",
    at: expect.any(String),
  });
});

test("the per-call route chosen while the record is trusted replaces the pipe it says", async () => {
  const reached = over("ssh");
  ok(await reached.client(CHOOSING).device("far-box").thread_list({}));
  await closeLinks();
  const client = reached.client({ FAP_DRIVERS_LINK: "exec" });

  ok(await client.device("far-box").thread_list({}));

  expect({
    starts: kinds(),
    route: (await recordOf(client.settings.stateDir, "far-box"))?.route,
  }).toEqual({
    starts: ["link", "call"],
    route: { kind: "exec", via: "ssh", at: expect.any(String) },
  });
});

test("a command in links.json is the pipe, ahead of the transport", async () => {
  writeLinks(rig.base, { "far-box": standInCommand(rig.base) });
  const client = over("hc").client(CHOOSING);

  ok(await client.device("far-box").thread_list({}));

  const route = (await recordOf(client.settings.stateDir, "far-box"))?.route;
  expect({ starts: kinds(), via: route?.via }).toEqual({ starts: ["link"], via: "command" });
});

test("FAP_DRIVERS_LINK=exec keeps the per-call route though a pipe could be held", async () => {
  writeLinks(rig.base, { "far-box": standInCommand(rig.base) });
  const client = over("ssh").client({ FAP_DRIVERS_LINK: "exec" });

  ok(await client.device("far-box").thread_list({}));

  expect(kinds()).toEqual(["call", "call"]);
});

test("FAP_DRIVERS_LINK=pipe over herdr-core is refused before any call or pipe runs", async () => {
  const client = over("hc").client({ FAP_DRIVERS_LINK: "pipe" });

  const listed = await client.device("far-box").thread_list({});

  expect({ ...refusal(listed), starts: kinds() }).toEqual({
    code: "unsupported",
    reason: "no_pipe",
    starts: [],
  });
});

test("a skill without link serve is served on the per-call route, and the record says old_skill", async () => {
  const reached = over("ssh");
  withoutLinkServe(reached);
  const client = reached.client(CHOOSING);

  ok(await client.device("far-box").thread_list({}));

  expect({
    starts: kinds(),
    route: (await recordOf(client.settings.stateDir, "far-box"))?.route,
  }).toEqual({
    starts: ["link", "call", "call"],
    route: { kind: "exec", via: "ssh", reason: "old_skill", at: expect.any(String) },
  });
});

test("FAP_DRIVERS_LINK=pipe turns a skill without link serve into link_serve_missing, with no per-call command and no route recorded", async () => {
  const reached = over("ssh");
  withoutLinkServe(reached);
  const client = reached.client({ FAP_DRIVERS_LINK: "pipe" });

  const listed = await client.device("far-box").thread_list({});

  const next = listed.kind === "error" ? listed.error.next_action : undefined;
  expect({ ...refusal(listed), install: next?.includes('device("far-box").install()') }).toEqual({
    code: "unsupported",
    reason: "link_serve_missing",
    install: true,
  });
  expect({
    starts: kinds(),
    route: (await recordOf(client.settings.stateDir, "far-box"))?.route,
  }).toEqual({ starts: ["link"], route: undefined });
});

test("a command reaching a skill without link serve, with no hc or ssh, answers link_serve_missing", async () => {
  const reached = over("ssh");
  withoutLinkServe(reached);
  const bare = join(rig.base, "bare-bin");
  mkdirSync(bare);
  symlinkSync(Bun.which("sh") ?? "/bin/sh", join(bare, "sh"));
  symlinkSync(Bun.which("bun") ?? process.execPath, join(bare, "bun"));
  const line = `HOME='${reached.far}' exec bun '${farSkill(reached)}/scripts/cli.ts' link serve`;
  writeLinks(rig.base, { "far-box": ["sh", "-c", line] });
  const client = reached.client({ ...CHOOSING, FAP_DRIVERS_TRANSPORT: "", PATH: bare });

  const listed = await client.device("far-box").thread_list({});

  expect({ ...refusal(listed), starts: kinds() }).toEqual({
    code: "unsupported",
    reason: "link_serve_missing",
    starts: [],
  });
});

test("a pipe that fails any other way answers device_unavailable, and no other route is tried", async () => {
  const client = over("ssh").client({ ...CHOOSING, FAKE_REACH_FAIL: "255" });

  const listed = await client.device("far-box").thread_list({});

  expect({ ...refusal(listed), starts: kinds() }).toEqual({
    code: "device_unavailable",
    reason: "hello_failed",
    starts: ["link"],
  });
});

test("the per-call route an old skill got is kept for ten minutes, then the pipe is tried again", async () => {
  const reached = over("ssh");
  withoutLinkServe(reached);
  const { settings } = reached.client(CHOOSING);
  const base = Date.now();
  const opened: number[] = [];
  for (const offset of [0, 599_000, 600_000]) {
    await linkTo(settings, "far-box", { clock: { now: () => base + offset } }).call(
      "thread_list",
      {},
    );
    // A new caller: the next call decides its route again, from the record.
    await closeLinks();
    opened.push(opens());
  }

  expect(opened).toEqual([1, 1, 2]);
});

test("two first calls at once choose the route once and share one pipe", async () => {
  const { settings } = over("ssh").client(CHOOSING);

  await Promise.all([
    linkTo(settings, "far-box").call("thread_list", {}),
    linkTo(settings, "far-box").call("thread_list", {}),
  ]);

  expect(opens()).toBe(1);
});

test("a cut after a thread_send frame answers delivery_unknown, with nothing sent on the per-call route", async () => {
  const pairs: ReturnType<typeof pipePair>[] = [];
  faulty = {
    name: "fault",
    private: true,
    open: () => {
      const pair = pipePair({ faults: [{ at: "after", when: callOf("thread_send") }] });
      pairs.push(pair);
      void (async () => {
        for await (const frame of framesOn(pair.far))
          if ("id" in frame && frame.method === "hello")
            await answer(pair.far, { id: frame.id, result: helloBody() });
      })();
      return Promise.resolve(pair.near);
    },
  };
  const { settings } = over("ssh").client(CHOOSING);
  const thread = "0f4c9a52-8d3b-4e7a-9c1d-2b6e8f0a1c3d";

  const sent = await linkTo(settings, "cut-box").call(
    "thread_send",
    { thread, message: "once" },
    { byId: true },
  );

  expect({
    reason: refusal(sent).reason,
    frames: pairs.flatMap((pair) => pair.sent()).filter(callOf("thread_send")).length,
    perCall: kinds(),
  }).toEqual({ reason: "delivery_unknown", frames: 1, perCall: [] });
});

test("cli.ts link serve answers a hello and a call on stdin and stdout, and exits when the pipe ends", async () => {
  const served = Bun.spawn([Bun.which("bun") ?? process.execPath, CLI, "link", "serve"], {
    env: testEnv(rig),
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  const hello = { jsonrpc: "2.0", id: 1, method: "hello", params: { versions: [1] } };
  const call = { jsonrpc: "2.0", id: 2, method: "call", params: { op: "thread_list", params: {} } };
  // A server that outlives a failed step is ended here, never left serving.
  try {
    await served.stdin.write(`${JSON.stringify(hello)}\n${JSON.stringify(call)}\n`);
    await served.stdin.end();

    const replies = (await new Response(served.stdout).text()).trim().split("\n");

    expect({
      ids: replies.map((line) => Number(JSON.parse(line).id)).sort((a, b) => a - b),
      code: await served.exited,
    }).toEqual({ ids: [1, 2], code: 0 });
  } finally {
    if (served.exitCode === null) served.kill();
    await served.exited;
  }
});
