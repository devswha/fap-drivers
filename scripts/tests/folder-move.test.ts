import { afterEach, expect, test } from "bun:test";
import { existsSync, lstatSync } from "node:fs";
import { join } from "node:path";
import { connect } from "../sdk.ts";
import { moveFolders } from "../src/core/thread-store/folder-move.ts";
import { configPair, statePair } from "../src/core/env-secrets/folders.ts";
import { ok, quiet, testEnv } from "./support/client.ts";
import { depsWith, linkOf, NOW, oldFolders } from "./support/folder-fixtures.ts";
import { makeRig, type Rig } from "./support/rig.ts";

let rig: Rig | undefined;
afterEach(() => {
  rig?.dispose();
  rig = undefined;
});

test("the first call moves a populated state folder, leaves a link behind, and reads its thread back", async () => {
  rig = makeRig();
  const { FAP_DRIVERS_STATE: _named, ...env } = testEnv(rig);
  const home = rig.base;
  const before = connect({ env: { ...env, FAP_DRIVERS_STATE: statePair(home).before }, home });
  const made = ok(await before.thread_create({ harness: "echo", name: "kept", prompt: "a" }));
  await quiet(before, made.thread.thread);

  const after = connect({ env, home });
  const read = ok(await after.thread_read({ thread: "kept" }));

  expect({
    response: read.turn?.response,
    stateDir: after.settings.stateDir,
    moved: existsSync(join(statePair(home).now, "threads", made.thread.thread)),
    link: linkOf(statePair(home).before),
  }).toEqual({
    response: "echo: a",
    stateDir: statePair(home).before,
    moved: true,
    link: statePair(home).now,
  });
});

test("both folders move, and each old path is left as a link to the new one", async () => {
  rig = makeRig();
  const home = rig.base;
  oldFolders(home, { at: new Date(NOW).toISOString(), pid: 4242, released_at: "x" });
  const { said, deps } = depsWith();

  const { outcome: moved } = await moveFolders(home, deps);

  expect({
    moved,
    said,
    state: linkOf(statePair(home).before),
    config: linkOf(configPair(home).before),
    links: existsSync(join(configPair(home).now, "links.json")),
  }).toEqual({
    moved: "moved",
    said: [],
    state: statePair(home).now,
    config: configPair(home).now,
    links: true,
  });
});

test("while a runner of the old folder lives nothing moves, and that is said once", async () => {
  rig = makeRig();
  const home = rig.base;
  oldFolders(home, { at: new Date(NOW).toISOString(), pid: 4242 });
  const { said, deps } = depsWith({}, true);

  const { outcome: moved } = await moveFolders(home, deps);

  expect({
    moved,
    said: said.length,
    state: lstatSync(statePair(home).before).isDirectory(),
    now: existsSync(statePair(home).now),
  }).toEqual({ moved: "runner_live", said: 1, state: true, now: false });
});

test("a rename that fails leaves the folder where it is and says why", async () => {
  rig = makeRig();
  const home = rig.base;
  oldFolders(home, { at: new Date(NOW).toISOString(), released_at: "x" });
  const { said, deps } = depsWith({ rename: () => Promise.reject(new Error("EXDEV")) });

  const { outcome: moved } = await moveFolders(home, deps);

  expect({
    moved,
    reported: said.map((line) => [
      line.includes(configPair(home).before),
      line.includes(statePair(home).before),
      line.includes("EXDEV"),
    ]),
    state: lstatSync(statePair(home).before).isDirectory(),
  }).toEqual({
    moved: "failed",
    reported: [
      [true, false, true],
      [false, true, true],
    ],
    state: true,
  });
});

test("a machine that never had the old folders gets the old paths as links, so an older skill beside this one shares them", async () => {
  rig = makeRig();
  const home = rig.base;
  const { said, deps } = depsWith();

  const first = (await moveFolders(home, deps)).outcome;
  const again = (await moveFolders(home, deps)).outcome;

  expect({
    first,
    again,
    said,
    state: linkOf(statePair(home).before),
    config: linkOf(configPair(home).before),
  }).toEqual({
    first: "linked",
    again: "nothing",
    said: [],
    state: statePair(home).now,
    config: configPair(home).now,
  });
});
