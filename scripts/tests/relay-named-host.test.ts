import { afterEach, beforeEach, expect, test } from "bun:test";
import { symlinkSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import type { Harness } from "../sdk.ts";
import { Refusal } from "../src/core/primitives/result.ts";
import { confirmed } from "../src/device/machine-probe.ts";
import { machineIn, readSources } from "../src/device/machines.ts";
import { STALE_AFTER_MS } from "../src/link/record.ts";
import { closeLinks } from "../src/link/select.ts";
import { ok, quietAll, refusal } from "./support/client.ts";
import { farSkill, skillAt, withoutLinkServe } from "./support/old-skill.ts";
import { CHOOSING, makeReach, routeStarts, type Reach } from "./support/reach.ts";
import { relayList, type RelayList } from "./support/relay-list.ts";
import { makeRig, type Rig } from "./support/rig.ts";

// A host the ssh reach reaches under the exact name of a device the caller's relay lists
// (device/machine-probe.ts). The stand-in reach logs a pipe opened to `link serve` as `link` and
// each per-call command as its own kind; the other machine reads its relay list once each time it
// is asked which relay device it is.

const DEVICE = "00000000000040008000000000000002";
const OTHER = "00000000000040008000000000000003";
const LISTED = { id: DEVICE, name: "far-box", online: true };

let rig: Rig;
let reach: Reach;
let relay: RelayList;
beforeEach(() => {
  rig = makeRig();
  reach = makeReach(rig, "ssh");
  relay = relayList(reach, join(rig.base, "relay"));
  relay.near([LISTED]);
});
afterEach(async () => {
  await closeLinks();
  rig.release();
  await quietAll(reach.there);
  rig.dispose();
});

// A fleet read's rows as [machine, freshness, error], or its refusal.
const rowsOf = (answer: Awaited<ReturnType<Harness["fleet"]>>) =>
  answer.kind === "ok"
    ? answer.machines.map((row) => [row.machine, row.freshness, row.error])
    : refusal(answer);
const HERE = "desk";
// The skill from before the link handshake and devices() (mixed-version.test.ts).
const OLDER = "d01c0c8881cd";

for (const [host, says] of [
  ["cannot read the relay", undefined],
  // What the relay CLI lists in a home with no relay identity, as a far home has.
  [
    "is on no relay (a far home)",
    [{ id: "local", name: "far-box", kind: "local", online: true, self: true }],
  ],
  ["names the device as its own", [{ ...LISTED, self: true }]],
] as const)
  test(`a host that ${host} is that machine, asked once over the one pipe its calls ride`, async () => {
    relay.far(says);
    const client = reach.client({ ...CHOOSING, PATH: relay.PATH });

    const made = ok(
      await client.device("far-box").thread_create({ harness: "echo", name: "named", prompt: "a" }),
    );
    ok(await client.thread_send({ thread: made.thread.thread, message: "b" }));
    const events = await Array.fromAsync(
      client.events({
        thread: made.thread.thread,
        all_scope: true,
        replay: true,
        until_idle: true,
      }),
    );
    ok(await client.thread_read({ thread: made.thread.thread }));

    expect({
      starts: routeStarts(reach),
      asked: relay.reads("far"),
      ended: events.filter((event) => event.kind === "turn_ended").length,
    }).toEqual({ starts: ["link"], asked: 1, ended: 2 });
  });

test("a host that names only another device is refused on an answer asked for now, and asked again next time", async () => {
  relay.far([{ id: OTHER, name: "elsewhere", online: true, self: true }, LISTED]);
  const client = reach.client({ ...CHOOSING, PATH: relay.PATH });

  const refused = await client.device("far-box").thread_create({ harness: "echo", name: "a" });
  relay.far([{ ...LISTED, self: true }]);
  const made = await client.device("far-box").thread_create({ harness: "echo", name: "b" });

  expect({
    refused: refusal(refused),
    candidates: refused.kind === "error" ? refused.error.details?.["candidates"] : undefined,
    made: made.kind,
    asked: relay.reads("far"),
    starts: routeStarts(reach),
  }).toEqual({
    refused: { code: "ambiguous_target", reason: "device_ambiguous" },
    candidates: ["far-box", DEVICE],
    made: "ok",
    asked: 2,
    starts: ["link"],
  });
});

test("a host the reach cannot connect to is unavailable, not ambiguous", async () => {
  const client = reach.client({ ...CHOOSING, PATH: relay.PATH, FAKE_REACH_FAIL: "255" });

  const listed = await client.device("far-box").thread_list({});

  expect(refusal(listed)).toEqual({ code: "device_unavailable", reason: "hello_failed" });
});

test(`a host whose skill (${OLDER}) cannot say which device it is is that device's relay row in fleet(), and a call there says why`, async () => {
  unlinkSync(farSkill(reach));
  symlinkSync(await skillAt(OLDER, join(rig.base, `skill-${OLDER}`)), farSkill(reach));
  const client = reach.client({ ...CHOOSING, PATH: relay.PATH, FAP_DRIVERS_MACHINE: HERE });

  const every = await client.fleet();
  const named = await client.fleet({ machines: ["far-box"] });
  const listed = await client.device("far-box").thread_list({});

  expect({
    every: rowsOf(every),
    named: rowsOf(named),
    listed: refusal(listed),
    device: listed.kind === "error" ? listed.error.details?.["device"] : undefined,
  }).toEqual({
    every: [
      [HERE, "live", undefined],
      [DEVICE, "cached", "relay_only"],
    ],
    named: [[DEVICE, "cached", "relay_only"]],
    listed: { code: "device_unavailable", reason: "identity_unknown" },
    device: "far-box",
  });
}, 60_000);

test("a host whose route this caller may not take is that device's relay row in fleet()", async () => {
  withoutLinkServe(reach);
  const client = reach.client({
    FAP_DRIVERS_LINK: "pipe",
    PATH: relay.PATH,
    FAP_DRIVERS_MACHINE: HERE,
  });

  const every = await client.fleet();

  expect(rowsOf(every)).toEqual([
    [HERE, "live", undefined],
    [DEVICE, "cached", "relay_only"],
  ]);
});

test("the host's answer is kept for ten minutes by the clock it is given, and asked again once older", async () => {
  relay.far([{ ...LISTED, self: true }]);
  const { settings } = reach.client({ PATH: relay.PATH });
  const machine = machineIn(await readSources(settings), "far-box");
  let at = Date.parse("2026-11-24T00:00:00.000Z");
  const now = () => at;

  await confirmed(settings, "far-box", machine, undefined, now);
  at += STALE_AFTER_MS - 1;
  await confirmed(settings, "far-box", machine, undefined, now);
  const within = relay.reads("far");
  at += 2;
  await confirmed(settings, "far-box", machine, undefined, now);

  expect({ within, after: relay.reads("far") }).toEqual({ within: 1, after: 2 });
});

test("a stop before the host is asked is device_unavailable, and starts nothing", async () => {
  const { settings } = reach.client({ ...CHOOSING, PATH: relay.PATH });
  const machine = machineIn(await readSources(settings), "far-box");

  const stopped = await confirmed(settings, "far-box", machine, AbortSignal.abort()).then(
    () => undefined,
    (error: unknown) => error,
  );

  expect({
    refusal: stopped instanceof Refusal ? stopped.body : stopped,
    starts: routeStarts(reach),
  }).toMatchObject({
    refusal: { code: "device_unavailable", details: { reason: "aborted" } },
    starts: [],
  });
});
