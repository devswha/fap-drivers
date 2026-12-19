import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Harness } from "../sdk.ts";
import { KIT_ENV } from "../src/conformance/protocol.ts";
import { waitForFile } from "../src/core/files.ts";
import type { WatchLine } from "../src/core/follow.ts";
import { savePointer } from "../src/device/pointers.ts";
import type { Transport } from "../src/device/reach.ts";
import { pointerLines } from "../src/device/streams.ts";
import { ok, quietAll, WAIT_MS } from "./support/client.ts";
import { makeReach, type Reach } from "./support/reach.ts";
import { relayList } from "./support/relay-list.ts";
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

// A file the pointer folder did not have: `watch --all` takes it as a pointer change and
// redials every dropped subscription, so the test decides when the redial happens.
const pokePointers = (): void => {
  writeFileSync(join(rig.base, "state", "remotes", "poke"), "");
};

const watchAll = (env: Record<string, string>) =>
  Bun.spawn([Bun.which("bun") ?? "bun", CLI, "watch", "--all"], {
    env: { ...reach.env, ...env },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
  });

for (const transport of ["ssh", "hc"] as const satisfies readonly Transport[]) {
  test(`over ${transport}, a turn that starts and ends while the subscription is down is shown after the redial`, async () => {
    const created = ok(
      await client.device("far-box").thread_create({ harness: "echo", name: "afar", prompt: "a" }),
    );
    await quietAll(reach.there);
    const cut = join(rig.base, "cut");
    const watcher = watchAll({ OMO_HARNESS_TRANSPORT: transport, FAKE_REACH_CUT: cut });

    expect(await waitForFile(cut, WAIT_MS)).toBe(true);
    // Sent on the device itself: the subscription that would carry it is down.
    ok(await reach.there.thread_send({ thread: created.thread.thread, message: "missed" }));
    await quietAll(reach.there);
    pokePointers();
    const shown = await readUntil(watcher.stdout, (text) =>
      text.includes("far-box/afar turn_ended t0002"),
    );
    watcher.kill();
    await watcher.exited;

    expect(shown).toContain("far-box/afar turn_started t0002");
    expect(shown).toContain("far-box/afar turn_ended t0002 success echo: missed");
  }, 60_000);
}

test("a reach that cannot even be started drops that one subscription with a notice and is redialled", async () => {
  await client.device("far-box").thread_create({ harness: "echo", name: "afar", prompt: "a" });
  await quietAll(reach.there);
  // An ssh whose interpreter is missing fails in the spawn itself, as one out of descriptors or
  // processes (EMFILE, EAGAIN) does, before any reach exists.
  const broken = join(rig.base, "broken-bin");
  mkdirSync(broken);
  writeFileSync(join(broken, "ssh"), "#!/nonexistent/interpreter\n");
  chmodSync(join(broken, "ssh"), 0o755);
  const watcher = watchAll({
    PATH: `${broken}:${reach.env["PATH"] ?? ""}`,
    OMO_HARNESS_POINTER_RESCAN_MS: "600000",
  });

  const notice = await readUntil(watcher.stdout, (text) => text.includes("far-box/afar notice "));
  rmSync(join(broken, "ssh"));
  symlinkSync(join(import.meta.dir, "support", "fake-reach.sh"), join(broken, "ssh"));
  const hold = rig.held.slice(0, -".held".length);
  const holding = reach.client({ [KIT_ENV.mode]: "hold", [KIT_ENV.hold]: hold });
  ok(await holding.thread_send({ thread: "afar", message: "after" }));
  expect(await waitForFile(rig.held, WAIT_MS)).toBe(true);
  pokePointers();
  await readUntil(watcher.stdout, (text) => text.includes("far-box/afar turn_started t0002"));
  rig.release();
  const ended = await readUntil(watcher.stdout, (text) =>
    text.includes("far-box/afar turn_ended t0002"),
  );
  watcher.kill();
  await watcher.exited;

  expect(notice).toMatch(/far-box\/afar notice .*ENOENT/);
  expect(ended).toContain("far-box/afar turn_ended t0002 success echo: after");
}, 60_000);

test("a pointer whose machine cannot be resolved shows a notice, and stays in the watch", async () => {
  const relay = relayList(reach, join(rig.base, "relay"));
  // A machine enrolled again whose old entry is still listed: its name names two relay devices.
  relay.near([
    { id: "00000000000040008000000000000011", name: "twin-box", online: false },
    { id: "00000000000040008000000000000012", name: "twin-box", online: true },
  ]);
  const { settings } = reach.client({ PATH: relay.PATH, OMO_HARNESS_POINTER_RESCAN_MS: "50" });
  await savePointer(settings.stateDir, {
    id: "p1",
    kind: "reach",
    reach: "ssh",
    device: "twin-box",
    harness: "echo",
    name: "afar",
    thread: Bun.randomUUIDv7(),
    idempotency_key: "k1",
    state: "open",
    last_seen: null,
  });
  const stop = new AbortController();
  const lines: WatchLine[] = [];
  const reading = (async () => {
    for await (const line of pointerLines(settings, stop.signal)) lines.push(line);
  })();

  // A later rescan resolves the pointer again: it was dropped with a notice, not forgotten.
  expect(await waitForFile(relay.readFile("near", 2), WAIT_MS)).toBe(true);
  stop.abort();
  await reading;

  expect(lines[0]).toEqual({
    name: "twin-box/afar",
    notice: expect.stringContaining("names more than one relay device"),
  });
  expect(lines.every((line) => "notice" in line)).toBe(true);
});

test("an error that is neither a refusal nor a system error ends the device stream", async () => {
  const { settings } = client;
  // A thread id no command line can carry: the spawn rejects its argument outright, which is a
  // defect in what this machine built, not a reach that failed for now.
  await savePointer(settings.stateDir, {
    id: "p1",
    kind: "reach",
    reach: "ssh",
    device: "far-box",
    harness: "echo",
    name: "afar",
    thread: "t\u0000far",
    idempotency_key: "k1",
    state: "open",
    last_seen: null,
  });
  const read = async (): Promise<unknown[]> => {
    const lines: unknown[] = [];
    for await (const line of pointerLines(settings, new AbortController().signal)) lines.push(line);
    return lines;
  };

  const ended = await read().then(
    () => undefined,
    (error: unknown) => error,
  );

  expect(ended).toBeInstanceOf(TypeError);
});
