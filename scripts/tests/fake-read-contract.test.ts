import { afterEach, beforeEach, expect, test } from "bun:test";
import { isRecord } from "../src/core/disk/files.ts";
import { ITEM_FLOOR_SINCE, MESSAGES_SINCE } from "../src/driver-kit/relay-recover.ts";
import { capabilityProblems, READ_CAPABILITIES } from "./support/fake-relay-wire.ts";
import { relayWorld } from "./support/fake-relay-world.ts";
import { makeRig, type Rig } from "./support/rig.ts";

// The omo fakes may read only what omo ships, each capability listed against the omo source line
// that provides it (READ_CAPABILITIES). Twice a fake offered more (an item seq as a session
// position, then older pages below omo's read window) and tests passed that omo would fail.

let rig: Rig;

beforeEach(() => {
  rig = makeRig();
});

afterEach(() => {
  rig.dispose();
});

const SHIPPED = { ITEM_FLOOR_SINCE, MESSAGES_SINCE } as const;

test("every read capability of the fake cites a release-named omo source line, or its gate's PR while unset", () => {
  expect(capabilityProblems(READ_CAPABILITIES, SHIPPED)).toEqual([]);
});

test("a gated capability citing its PR fails once its gate names a release", () => {
  const released = { ...SHIPPED, MESSAGES_SINCE: "5.2.0" };

  expect(capabilityProblems(READ_CAPABILITIES, released)).toEqual([
    "messages: cites no release-named source line",
  ]);
  const cited = {
    ...READ_CAPABILITIES,
    messages: {
      cites: "v5.1.90 thread-messages.ts:12 the newest messages",
      gate: "MESSAGES_SINCE" as const,
    },
  };
  expect(capabilityProblems(cited, released)).toEqual([
    "messages: MESSAGES_SINCE is 5.2.0, but it cites v5.1.90",
  ]);
  expect(
    capabilityProblems(
      { ...cited, messages: { ...cited.messages, cites: "v5.2.0 thread-messages.ts:12 x" } },
      released,
    ),
  ).toEqual([]);
});

test("the fake honours no read option omo does not ship", async () => {
  const world = relayWorld(process.env, true);
  const opened = world.open("00000000000040008000000000000002", rig.base);
  const thread = isRecord(opened.json) ? String(opened.json["thread"]) : "";

  for (const option of ["tail_items", "before", "limit"]) {
    expect(await world.read(thread, { [option]: "1" })).toMatchObject({
      json: { kind: "error", error: { code: "invalid_arguments" } },
    });
  }
  expect(await world.read(thread, { after: "entry-1:0" })).toMatchObject({
    json: { kind: "error", error: { code: "invalid_arguments" } },
  });
});
