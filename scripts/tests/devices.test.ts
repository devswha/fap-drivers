import { safeSignal } from "./support/safe-signal.ts";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Harness } from "../sdk.ts";
import { KIT_ENV } from "../src/conformance/protocol.ts";
import { waitForFile } from "../src/core/disk/files.ts";
import { isAlive } from "../src/core/process/lock.ts";
import { loadPointers } from "../src/device/pointers.ts";
import { ok, quietAll, WAIT_MS } from "./support/client.ts";
import { makeReach, type Reach } from "./support/reach.ts";
import { makeRig, type Rig } from "./support/rig.ts";
import { readUntil } from "./support/stream.ts";

const CLI = join(import.meta.dir, "..", "cli.ts");

let rig: Rig;
let reach: Reach;
let client: Harness;

beforeEach(() => {
  rig = makeRig();
  reach = makeReach(rig, "ssh");
  client = reach.client();
});

afterEach(async () => {
  rig.release();
  await quietAll(reach.there);
  await quietAll(reach.client());
  rig.dispose();
});

const pointers = () => loadPointers(join(rig.base, "state"));

const codeOf = (result: { readonly kind: string; readonly error?: { readonly code: string } }) =>
  result.error?.code ?? result.kind;

const streamPids = (): number[] =>
  reach
    .starts()
    .filter((line) => line.kind === "stream")
    .map((line) => line.pid);

const onDevice = async (name: string, prompt = "hi", on: Harness = client) => {
  const created = ok(await on.device("far-box").thread_create({ harness: "echo", name, prompt }));
  return created.thread.thread;
};

test("a create on a device writes an open pointer to the device thread", async () => {
  const thread = await onDevice("afar");

  expect(await pointers()).toEqual([
    expect.objectContaining({ device: "far-box", thread, name: "afar", state: "open" }),
  ]);
});

test("a forwarded first prompt reads defaults and resolves skill paths on its receiver", async () => {
  for (const home of [rig.base, reach.far]) {
    const folder = join(home, ".config", "fap-drivers");
    mkdirSync(folder, { recursive: true });
    writeFileSync(
      join(folder, "defaults.json"),
      home === reach.far
        ? JSON.stringify({ skills: ["target"], preamble: "On receiver." })
        : "invalid caller config",
    );
  }
  const folder = join(reach.far, ".agents", "skills", "on-target");
  mkdirSync(folder);
  const path = join(folder, "SKILL.md");
  writeFileSync(path, "---\nname: target\ndescription: target skill\n---\n");
  const thread = await onDevice("afar", "hi", reach.client({ FAKE_HC_CLEAN_ENV: "1" }));
  const read = ok(await client.device("far-box").thread_read({ thread, wait_ms: WAIT_MS }));
  expect(read.thread).toMatchObject({ default_skills: ["target"], preamble: "On receiver." });
  expect(read.turn?.response).toContain(
    `On receiver.\n\nActivate these skills first and follow them: target (${path}).\n\nhi`,
  );
});

test("a create's first-message receipt is addressed by the device name, as a send's is", async () => {
  const created = ok(
    await client.device("far-box").thread_create({ harness: "echo", name: "afar", prompt: "hi" }),
  );
  const { thread } = created.thread;
  await quietAll(reach.there);
  const sent = ok(await client.device("far-box").thread_send({ thread, message: "again" }));

  expect([created.prompt?.address, sent.address]).toEqual([
    `far-box/${thread}`,
    `far-box/${thread}`,
  ]);
});

test("the top-level list shows a local thread and a device thread, each client its own machine's", async () => {
  ok(await client.thread_create({ harness: "echo", name: "near", prompt: "a" }));
  const afar = await onDevice("afar");
  await quietAll(reach.there);

  const { threads } = ok(await client.thread_list());
  const here = ok(await client.here.thread_list()).threads;
  const there = ok(await client.device("far-box").thread_list()).threads;

  expect(threads.map((row) => row.name)).toEqual(["near", "afar"]);
  expect(threads[1]).toMatchObject({ device: "far-box", status: "idle" });
  expect(here.map((row) => row.name)).toEqual(["near"]);
  expect(there).toEqual([
    expect.objectContaining({ thread: `far-box/${afar}`, device: "far-box", name: "afar" }),
  ]);
});

test("a device asked for its threads lists its own and asks no third machine", async () => {
  // The stand-in's third machine is the far home again, so the far state holds both threads and
  // a pointer to one of them.
  ok(await reach.there.device("third-box").thread_create({ harness: "echo", name: "onward" }));
  ok(await reach.there.thread_create({ harness: "echo", name: "resident" }));
  const before = reach.starts().length;

  const { threads } = ok(await client.device("far-box").thread_list());

  expect(threads.map((row) => row.name).sort()).toEqual(["onward", "resident"]);
  // The first call on a device with no learned record pays one hello before the call itself;
  // neither start leaves the far machine, so it still asks no third one.
  expect(reach.starts().length - before).toBe(2);
});

test("a call on a device client reads that machine's thread by the id it has there", async () => {
  const thread = await onDevice("afar");

  const read = ok(await client.device("far-box").thread_read({ thread, wait_ms: WAIT_MS }));

  expect(read).toMatchObject({ device: "far-box", turn: { response: "echo: hi" } });
}, 60_000);

test("models on a device asks that machine for a process harness and answers locally for a relay one", async () => {
  const echo = JSON.stringify(join(import.meta.dir, "support", "echo-driver.ts"));
  const drivers = join(reach.far, ".config", "fap-drivers", "drivers");
  mkdirSync(drivers, { recursive: true });
  writeFileSync(
    join(drivers, "far-listed.ts"),
    [
      `import { driver as echo } from ${echo};`,
      "export const driver = (kit) => {",
      "  const base = echo(kit);",
      "  const capabilities = { ...base.capabilities, models: 'listed' };",
      "  return { ...base, id: 'far-listed', capabilities, models: async () => [{ id: 'far-m1' }] };",
      "};",
    ].join("\n"),
  );

  const there = ok(await client.device("far-box").models({ harness: "far-listed" }));
  const before = reach.starts().length;
  const relayed = await client.device("far-box").models({ harness: "omo" });

  expect(there).toMatchObject({ harness: "far-listed", models: [{ id: "far-m1" }] });
  expect(codeOf(relayed)).toBe("unsupported");
  expect(reach.starts().length).toBe(before);
});

test("device('local') is here and device(name).events follows that machine's thread", async () => {
  expect(client.device("local")).toBe(client.here);
  const thread = await onDevice("afar");

  const events = [];
  for await (const event of client
    .device("far-box")
    .events({ thread, replay: true, until_idle: true })) {
    events.push(event);
  }

  expect(events.map((event) => event.kind)).toContain("turn_ended");
  expect(events.at(-1)).toEqual({ kind: "idle" });
});

test("a harness only the device has is created there and is no harness here", async () => {
  const echo = JSON.stringify(join(import.meta.dir, "support", "echo-driver.ts"));
  const drivers = join(reach.far, ".config", "fap-drivers", "drivers");
  mkdirSync(drivers, { recursive: true });
  writeFileSync(
    join(drivers, "far-only.ts"),
    [
      `import { driver as echo } from ${echo};`,
      "export const driver = (kit) => ({ ...echo(kit), id: 'far-only' });",
    ].join("\n"),
  );

  const there = ok(await client.device("far-box").thread_create({ harness: "far-only" }));
  const here = await client.thread_create({ harness: "far-only" });

  expect(there.thread).toMatchObject({ harness: "far-only" });
  expect(codeOf(here)).toBe("invalid_arguments");
});

test("the CLI's call takes the device beside the op and creates the thread there", async () => {
  const child = Bun.spawn(
    [Bun.which("bun") ?? "bun", CLI, "call", "thread_create", "-", "--device", "far-box"],
    {
      env: reach.env,
      stdin: new Blob(['{"harness":"echo","name":"by-cli","prompt":"hi"}']),
      stdout: "pipe",
      stderr: "ignore",
    },
  );
  const answer: unknown = JSON.parse(await new Response(child.stdout).text());
  await child.exited;

  expect(answer).toMatchObject({ kind: "ok", device: "far-box", thread: { name: "by-cli" } });
  expect(await pointers()).toEqual([
    expect.objectContaining({ device: "far-box", name: "by-cli", state: "open" }),
  ]);
});

test("events on a device thread are typed, end idle, and leave no reach running", async () => {
  await onDevice("afar");

  const events = [];
  for await (const event of client.events({ thread: "afar", replay: true, until_idle: true })) {
    events.push(event);
  }

  const seqs = events.flatMap((event) => ("seq" in event ? [event.seq] : []));
  expect(events.map((event) => event.kind)).toContain("turn_ended");
  expect(events.at(-1)).toEqual({ kind: "idle" });
  expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
  expect(streamPids().filter(isAlive)).toEqual([]);
});

test("a send by name goes to the device thread", async () => {
  await onDevice("afar");
  await quietAll(reach.there);

  const sent = ok(await client.thread_send({ thread: "afar", message: "again" }));
  const read = ok(await client.thread_read({ thread: "afar", wait_ms: WAIT_MS }));

  expect(sent).toMatchObject({ device: "far-box", turn_id: "t0002" });
  expect(read.turn).toMatchObject({ status: "success", response: "echo: again" });
}, 60_000);

test("a close removes the pointer once the device confirms", async () => {
  await onDevice("afar");
  await quietAll(reach.there);

  const closed = ok(await client.thread_close({ thread: "afar" }));

  expect(closed).toMatchObject({ device: "far-box", closed: true });
  expect(await pointers()).toEqual([]);
});

test("an offline device keeps the pointer and says when it last answered", async () => {
  await onDevice("afar");
  const offline = reach.client({ FAKE_REACH_FAIL: "255" });

  const refused = await offline.thread_send({ thread: "afar", message: "hello?" });

  expect(codeOf(refused)).toBe("device_unavailable");
  expect(refused.kind === "error" ? refused.error.details?.["last_seen"] : null).toBeString();
  expect(await pointers()).toHaveLength(1);
});

test("watch --all follows local and device threads and redials a dropped device reach", async () => {
  const hold = rig.held.slice(0, -".held".length);
  const holding = reach.client({ [KIT_ENV.mode]: "hold", [KIT_ENV.hold]: hold });
  ok(await holding.thread_create({ harness: "echo", name: "near", prompt: "a" }));
  await onDevice("afar", "b", holding);
  expect(await waitForFile(rig.held, WAIT_MS)).toBe(true);
  const watcher = Bun.spawn([Bun.which("bun") ?? "bun", CLI, "watch", "--all"], {
    // The dropped subscription is redialled on the next rescan, which is not waited out here.
    env: {
      ...reach.env,
      FAKE_REACH_DROP: join(rig.base, "dropped"),
      FAP_DRIVERS_POINTER_RESCAN_MS: "50",
    },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
  });
  const both = (kind: string) => (text: string) =>
    text.includes(`near ${kind} `) && text.includes(`far-box/afar ${kind} `);

  let second: string;
  try {
    await readUntil(watcher.stdout, both("turn_started"));
    rig.release();
    await readUntil(watcher.stdout, both("turn_ended"));
    ok(await client.thread_send({ thread: "afar", message: "second" }));
    second = await readUntil(watcher.stdout, (text) =>
      text.includes("far-box/afar turn_ended t0002"),
    );
  } finally {
    if (watcher.exitCode === null && watcher.signalCode === null)
      safeSignal(watcher.pid, "SIGTERM");
    await watcher.exited;
  }

  expect(second).toContain("far-box/afar turn_ended t0002 success echo: second");
  expect(streamPids()).toHaveLength(2);
  expect(streamPids().filter(isAlive)).toEqual([]);
}, 60_000);

// A real `hc run` prints nothing until its command exits, so over herdr-core a device thread is
// followed by repeated short reads, each ending at its first new events.
test("over herdr-core, watch --all wakes on each turn of a device thread", async () => {
  await onDevice("afar");
  await quietAll(reach.there);
  const watcher = Bun.spawn([Bun.which("bun") ?? "bun", CLI, "watch", "--all"], {
    env: { ...reach.env, FAP_DRIVERS_TRANSPORT: "hc" },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
  });

  // The turn is held until the watcher shows it started: a turn that ended before the watcher
  // first listed the device thread would never be shown to it.
  const hold = rig.held.slice(0, -".held".length);
  const holding = reach.client({ [KIT_ENV.mode]: "hold", [KIT_ENV.hold]: hold });
  let second: string;
  let third: string;
  try {
    ok(await holding.thread_send({ thread: "afar", message: "second" }));
    await readUntil(watcher.stdout, (text) => text.includes("far-box/afar turn_started t0002"));
    rig.release();
    second = await readUntil(watcher.stdout, (text) =>
      text.includes("far-box/afar turn_ended t0002"),
    );
    ok(await client.thread_send({ thread: "afar", message: "third" }));
    third = await readUntil(watcher.stdout, (text) =>
      text.includes("far-box/afar turn_ended t0003"),
    );
  } finally {
    if (watcher.exitCode === null && watcher.signalCode === null)
      safeSignal(watcher.pid, "SIGTERM");
    await watcher.exited;
  }

  expect(second).toContain("far-box/afar turn_ended t0002 success echo: second");
  expect(third).toContain("far-box/afar turn_ended t0003 success echo: third");
  expect(
    reach
      .starts()
      .filter((line) => line.kind === "poll")
      .map((line) => line.pid)
      .filter(isAlive),
  ).toEqual([]);
}, 60_000);
