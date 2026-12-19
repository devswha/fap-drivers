import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isRecord } from "../src/core/disk/files.ts";
import type { ErrorBody } from "../src/core/primitives/result.ts";
import { linkTo } from "../src/link/link.ts";
import { closeLinks } from "../src/link/select.ts";
import { quietAll } from "./support/client.ts";
import { makeReach, type Reach } from "./support/reach.ts";
import { makeRig, type Rig } from "./support/rig.ts";

// A call that never reached its machine says when this caller last saw that machine answer: the
// later of its link record's last hello and the last fleet read it answered, or null when neither
// holds one (link/last-seen.ts). A name no machine has, as the reach itself says, is not_found.

const OLDER = "2026-01-02T03:04:05.000Z";
const NEWER = "2026-02-03T04:05:06.000Z";

let rig: Rig;
let reach: Reach | undefined;
beforeEach(() => {
  rig = makeRig();
});
afterEach(async () => {
  await closeLinks();
  rig.release();
  if (reach !== undefined) await quietAll(reach.there);
  reach = undefined;
  rig.dispose();
});

// A thread_list to `device` over a reach that is down, after `remember` wrote what this caller
// keeps of that machine into its state folder.
const listDown = async (device: string, remember: (state: string) => void): Promise<ErrorBody> => {
  reach = makeReach(rig, "ssh");
  const { settings } = reach.client({ FAKE_REACH_FAIL: "255" });
  remember(settings.stateDir);
  const answered = await linkTo(settings, device).call("thread_list", {});
  if (answered.kind !== "error") throw new Error(`expected a refusal: ${JSON.stringify(answered)}`);
  return answered.error;
};

const linkRecord = (state: string, device: string, checked_at: string): void => {
  mkdirSync(join(state, "links"), { recursive: true });
  writeFileSync(join(state, "links", `${device}.json`), JSON.stringify({ checked_at }));
};

const fleetMemory = (state: string, machine: string, last_ok_at: string): void => {
  mkdirSync(join(state, "fleet"), { recursive: true });
  const row = { machine, last_ok_at, last_seen_state: "connected" };
  writeFileSync(join(state, "fleet", "machines.json"), JSON.stringify([row]));
};

const said = (error: ErrorBody) => {
  const link = error.details?.["link"];
  return {
    code: error.code,
    reason: error.details?.["reason"],
    phase: isRecord(link) ? link["phase"] : undefined,
    last_seen: error.details?.["last_seen"],
  };
};

test("a call that never reached its machine says it was last seen at its link record's last hello, when that is the later record", async () => {
  const error = await listDown("peer", (state) => {
    linkRecord(state, "peer", NEWER);
    fleetMemory(state, "peer", OLDER);
  });

  expect(said(error)).toEqual({
    code: "device_unavailable",
    reason: "hello_failed",
    phase: "not_reached",
    last_seen: NEWER,
  });
  expect(error.message).toEndWith(`peer was last seen ${NEWER}.`);
});

test("a call that never reached its machine says it was last seen at the last fleet read it answered, a case variant of its name included", async () => {
  const error = await listDown("peer", (state) => {
    linkRecord(state, "peer", OLDER);
    fleetMemory(state, "Peer", NEWER);
  });

  expect(said(error).last_seen).toBe(NEWER);
});

test("a call that never reached a machine this caller holds no record of says it was never seen", async () => {
  const error = await listDown("peer", () => undefined);

  expect(said(error)).toEqual({
    code: "device_unavailable",
    reason: "hello_failed",
    phase: "not_reached",
    last_seen: null,
  });
  expect(error.message).toEndWith("peer was never seen by this caller.");
});

test("over herdr-core, a name on no roster is not_found naming the device, with no roster in its output", async () => {
  reach = makeReach(rig, "hc");
  const PATH = reach.program(
    "hc",
    [
      `if [ "$1" = exec ]; then echo 'hc: no machine named nowhere (known: far-box, other-box)' >&2; exit 1; fi`,
      `exec '${join(rig.base, "reach-bin", "hc")}' "$@"`,
    ].join("\n"),
  );

  const listed = await reach.client({ PATH }).device("nowhere").thread_list({});

  if (listed.kind !== "error") throw new Error(`expected a refusal: ${JSON.stringify(listed)}`);
  expect({ ...said(listed.error), device: listed.error.details?.["device"] }).toEqual({
    code: "not_found",
    reason: "device_unknown",
    phase: "not_reached",
    last_seen: null,
    device: "nowhere",
  });
  expect(listed.error.details?.["output"]).toBeUndefined();
});
