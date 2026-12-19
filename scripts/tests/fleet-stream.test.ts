import { afterEach, beforeEach, expect, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { resolveSettings } from "../src/core/env-secrets/env.ts";
import { BACKLOG_CAP, fleetEvents, type FleetEvent } from "../src/core/fleet/fleet-stream.ts";
import { fakeClock } from "./support/clock.ts";
import { testEnv } from "./support/client.ts";
import { makeReach } from "./support/reach.ts";
import { makeRig, type Rig } from "./support/rig.ts";

const HERE = "build-box";

let rig: Rig;
let stop: AbortController;

beforeEach(() => {
  rig = makeRig();
  stop = new AbortController();
});

afterEach(() => {
  stop.abort();
  rig.dispose();
});

const settings = (extra: Record<string, string> = {}) =>
  resolveSettings({ env: { ...testEnv(rig), FAP_DRIVERS_MACHINE: HERE, ...extra } });

const next = async (stream: AsyncGenerator<FleetEvent>): Promise<FleetEvent> => {
  const step = await stream.next();
  if (step.done === true) throw new Error("the stream ended");
  return step.value;
};

test("a snapshot first, then one upsert per new thread and a remove when it goes", async () => {
  const time = fakeClock();
  const stream = fleetEvents(settings(), {
    machines: "local",
    local_interval_ms: 1_000,
    clock: time.clock,
    signal: stop.signal,
  });

  const first = await next(stream);
  const dir = await rig.thread({ mode: "print" });
  await time.tick(1_000);
  const added = await next(stream);
  await time.tick(1_000);
  await time.tick(60_000);
  rmSync(dir, { recursive: true, force: true });
  await time.tick(1_000);
  const removed = await next(stream);

  expect(first).toMatchObject({ seq: 1, kind: "snapshot", snapshot: { nodes: [] } });
  expect(added).toMatchObject({ seq: 2, kind: "upsert", node: { thread: basename(dir) } });
  expect(removed).toEqual({
    seq: 3,
    at: expect.any(String),
    kind: "remove",
    id: `${HERE}/${basename(dir)}`,
  });
});

test("a device that stops answering is a machine event", async () => {
  const reach = makeReach(rig, "ssh");
  const down = join(rig.base, "down");
  const ssh = join(rig.base, "reach-bin", "ssh");
  const PATH = reach.program("ssh", `[ -e '${down}' ] && exit 255\nexec '${ssh}' "$@"`);
  const time = fakeClock();
  const stream = fleetEvents(settings({ ...reach.env, PATH, FAP_DRIVERS_MACHINE: HERE }), {
    machines: ["far-box"],
    device_interval_ms: 1_000,
    local_interval_ms: 3_600_000,
    clock: time.clock,
    signal: stop.signal,
  });

  const first = await next(stream);
  writeFileSync(down, "");
  await time.tick(1_000);
  const changed = await next(stream);

  expect(first).toMatchObject({
    kind: "snapshot",
    snapshot: { machines: [{ freshness: "live" }] },
  });
  expect(changed).toMatchObject({
    seq: 2,
    kind: "machine",
    machine: { machine: "far-box", freshness: "unreachable" },
  });
});

test("a consumer more than the cap behind gets one resync instead of the backlog", async () => {
  const time = fakeClock();
  const stream = fleetEvents(settings(), {
    machines: "local",
    local_interval_ms: 1_000,
    clock: time.clock,
    signal: stop.signal,
  });
  await next(stream);
  for (let index = 0; index <= BACKLOG_CAP; index += 1) await rig.thread({ mode: "print" });

  await time.tick(1_000);
  const caught = await next(stream);

  expect(caught.kind).toBe("resync");
  expect(caught.kind === "resync" && caught.snapshot.nodes).toHaveLength(BACKLOG_CAP + 1);
  expect(caught.seq).toBeGreaterThan(BACKLOG_CAP);
});

test("an abort ends the stream and leaves no wait behind", async () => {
  const time = fakeClock();
  const stream = fleetEvents(settings(), {
    machines: "local",
    clock: time.clock,
    signal: stop.signal,
  });
  await next(stream);
  const waiting = stream.next();

  stop.abort();

  expect(await waiting).toEqual({ done: true, value: undefined });
  expect(time.pending()).toBe(0);
});

test("a device leaving the roster, then a roster that cannot be read, are machine events", async () => {
  const reach = makeReach(rig, "hc");
  const file = join(rig.base, "roster.json");
  const hc = join(rig.base, "reach-bin", "hc");
  const PATH = reach.program(
    "hc",
    `if [ "$1" = machine ]; then [ -e '${file}' ] && cat '${file}' && exit 0; exit 1; fi\nexec '${hc}' "$@"`,
  );
  const roster = (state: string) => JSON.stringify({ machines: [{ name: "far-box", state }] });
  writeFileSync(file, roster("connected"));
  const time = fakeClock();
  const stream = fleetEvents(settings({ ...reach.env, PATH, FAP_DRIVERS_MACHINE: HERE }), {
    device_interval_ms: 1_000,
    local_interval_ms: 3_600_000,
    clock: time.clock,
    signal: stop.signal,
  });

  const first = await next(stream);
  writeFileSync(file, roster("disconnected"));
  await time.tick(1_000);
  const left = await next(stream);
  rmSync(file);
  await time.tick(1_000);
  const lost = await next(stream);

  expect(first).toMatchObject({ kind: "snapshot" });
  expect(first.kind === "snapshot" && first.snapshot.machines[1]).toMatchObject({
    machine: "far-box",
    freshness: "live",
  });
  expect(left).toMatchObject({
    kind: "machine",
    machine: { machine: "far-box", freshness: "unreachable", error: "roster:disconnected" },
  });
  expect(lost).toMatchObject({
    kind: "machine",
    machine: { machine: "far-box", freshness: "unreachable", error: "roster_unavailable" },
  });
});

test("a resync after the roster is lost still lists the device that answered before", async () => {
  const reach = makeReach(rig, "hc");
  const file = join(rig.base, "roster.json");
  const hc = join(rig.base, "reach-bin", "hc");
  const PATH = reach.program(
    "hc",
    `if [ "$1" = machine ]; then [ -e '${file}' ] && cat '${file}' && exit 0; exit 1; fi\nexec '${hc}' "$@"`,
  );
  writeFileSync(file, JSON.stringify({ machines: [{ name: "far-box", state: "connected" }] }));
  const time = fakeClock();
  const stream = fleetEvents(settings({ ...reach.env, PATH, FAP_DRIVERS_MACHINE: HERE }), {
    device_interval_ms: 1_000,
    local_interval_ms: 1_000,
    clock: time.clock,
    signal: stop.signal,
  });
  await next(stream);

  rmSync(file);
  for (let index = 0; index <= BACKLOG_CAP; index += 1) await rig.thread({ mode: "print" });
  await time.tick(1_000);
  const caught = await next(stream);

  expect(caught.kind).toBe("resync");
  const far = caught.kind === "resync" ? caught.snapshot.machines[1] : undefined;
  expect(far).toMatchObject({
    machine: "far-box",
    freshness: "unreachable",
    error: "roster_unavailable",
  });
});
