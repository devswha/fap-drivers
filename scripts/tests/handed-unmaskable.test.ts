import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { connect } from "../sdk.ts";
import { ok, testEnv } from "./support/client.ts";
import { makeReach } from "./support/reach.ts";
import { makeRig, type Rig } from "./support/rig.ts";

// A handed value written only with whitespace and JSON's structural characters (, : [ ] { })
// would be found only between the tokens of a JSON line, where hiding it would rewrite the line's
// syntax and leaving it would keep it: such a value is refused by name before anything is posted,
// here and before a call is forwarded to another machine.

let rig: Rig;

beforeEach(() => {
  rig = makeRig();
});

afterEach(() => {
  rig.dispose();
});

const NAME = "HARNESS_TEST_COLOR";
const VALUES = ["        ", "{ , : [ ] }  ", "\t,\n:\t,\n:\t"];
const refused = {
  kind: "error",
  error: { details: { reason: "env_value_structural", names: [NAME] } },
};

test("a handed value of only whitespace and JSON structure is refused by name before anything is posted", async () => {
  const plain = connect({ env: testEnv(rig), home: rig.base });
  const { thread } = ok(await plain.thread_create({ harness: "echo" })).thread;

  for (const value of VALUES) {
    const handed = connect({ env: { ...testEnv(rig), [NAME]: value }, home: rig.base });

    expect(await handed.thread_create({ harness: "echo", prompt: "hello" })).toMatchObject(refused);
    expect(await handed.thread_send({ thread, message: "hello" })).toMatchObject(refused);
  }
  const listed = ok(await plain.thread_list({ all_scope: true })).threads;
  expect(listed.map((row) => row.thread)).toEqual([thread]);
  expect(existsSync(join(rig.base, "state", "threads", thread, "turns", "t0001"))).toBe(false);
});

test("a call for another machine with such a value is refused by name before it is forwarded", async () => {
  const reach = makeReach(rig, "ssh");

  for (const value of VALUES) {
    const far = reach.client({ [NAME]: value }).device("far-box");

    expect(await far.thread_create({ harness: "echo", prompt: "hello" })).toMatchObject(refused);
  }
  expect(reach.starts()).toEqual([]);
}, 60_000);

// A value spelled by the marker or the safe record that stands for a masked line, or across their
// edges, could be written by masking itself: it is refused by name like a value inside the marker.
test("a handed value found inside the safe record is refused by name before anything is posted", async () => {
  for (const value of ["synthetic-tail[null]", "[null]-synthetic-head", "x<handed value>y"]) {
    const handed = connect({ env: { ...testEnv(rig), [NAME]: value }, home: rig.base });

    expect(await handed.thread_create({ harness: "echo", prompt: "hello" })).toMatchObject({
      kind: "error",
      error: { details: { reason: "env_in_marker", names: [NAME] } },
    });
  }
  expect(
    ok(await connect({ env: testEnv(rig), home: rig.base }).thread_list({ all_scope: true }))
      .threads,
  ).toEqual([]);
});
