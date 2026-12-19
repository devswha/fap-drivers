import { afterEach, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { connect } from "../sdk.ts";
import { moveFolders } from "../src/core/thread-store/folder-move.ts";
import { configPair, statePair } from "../src/core/env-secrets/folders.ts";
import { ok, quiet, testEnv } from "./support/client.ts";
import { depsWith, linkOf, NOW, put } from "./support/folder-fixtures.ts";
import { makeRig, type Rig } from "./support/rig.ts";

// The new folder can exist before the first call as a real folder of its own (the get-started
// text makes ~/.config/fap-drivers/drivers; a tool drops a spec file there). The old folder's
// entries then move into it, a namesake stays where it is and is named, and the old path becomes
// a link only once it is empty.

let rig: Rig | undefined;
afterEach(() => {
  rig?.dispose();
  rig = undefined;
});

const released = JSON.stringify({ at: new Date(NOW).toISOString(), released_at: "x" });

// A thread made in the old state folder, and a new state folder that already exists beside it.
const madeInOld = async () => {
  rig = makeRig();
  const { FAP_DRIVERS_STATE: _named, ...env } = testEnv(rig);
  const home = rig.base;
  const before = connect({ env: { ...env, FAP_DRIVERS_STATE: statePair(home).before }, home });
  const made = ok(await before.thread_create({ harness: "echo", name: "kept", prompt: "a" }));
  await quiet(before, made.thread.thread);
  mkdirSync(join(statePair(home).now, "threads"), { recursive: true });
  return { env, home, thread: made.thread.thread };
};

test("with both folders real and their entries apart, one call moves them all and leaves a link", async () => {
  const { env, home, thread } = await madeInOld();

  const read = ok(await connect({ env, home }).thread_read({ thread: "kept" }));

  expect({
    response: read.turn?.response,
    moved: existsSync(join(statePair(home).now, "threads", thread)),
    link: linkOf(statePair(home).before),
  }).toEqual({ response: "echo: a", moved: true, link: statePair(home).now });
});

test("a namesake in both folders is never overwritten: it stays in the old one, named once", async () => {
  rig = makeRig();
  const home = rig.base;
  const config = configPair(home);
  const state = statePair(home);
  put(join(config.before, "links.json"), "old");
  put(join(config.before, "drivers", "a.ts"), "a");
  put(join(config.now, "links.json"), "new");
  put(join(state.before, "threads", "t1", "thread.json"), "old t1");
  put(join(state.before, "threads", "t2", "thread.json"), "t2");
  put(join(state.now, "threads", "t1", "thread.json"), "new t1");
  const { said, deps } = depsWith();

  await moveFolders(home, deps);

  expect({
    links: readFileSync(join(config.now, "links.json"), "utf8"),
    driver: existsSync(join(config.now, "drivers", "a.ts")),
    t1: readFileSync(join(state.now, "threads", "t1", "thread.json"), "utf8"),
    t2: existsSync(join(state.now, "threads", "t2", "thread.json")),
    leftConfig: readFileSync(join(config.before, "links.json"), "utf8"),
    leftThread: readFileSync(join(state.before, "threads", "t1", "thread.json"), "utf8"),
    oldStillReal: [lstatSync(config.before).isDirectory(), lstatSync(state.before).isDirectory()],
    said: said.map((line) => [line.includes("links.json"), line.includes(join("threads", "t1"))]),
  }).toEqual({
    links: "new",
    driver: true,
    t1: "new t1",
    t2: true,
    leftConfig: "old",
    leftThread: "old t1",
    oldStillReal: [true, true],
    said: [
      [true, false],
      [false, true],
    ],
  });
});

test("with both folders real, a live runner of the old one keeps every thread where it is, and the call reads it there", async () => {
  const { env, home, thread } = await madeInOld();
  put(
    join(statePair(home).before, "threads", thread, "runner.99.json"),
    JSON.stringify({ at: new Date().toISOString(), pid: process.pid }),
  );
  const { said, deps } = depsWith({}, true);

  const moved = await moveFolders(home, deps);
  const read = ok(await connect({ env, home }).thread_read({ thread: "kept" }));

  expect({
    moved: moved.outcome,
    said: said.length,
    response: read.turn?.response,
    kept: existsSync(join(statePair(home).before, "threads", thread)),
    oldStillReal: lstatSync(statePair(home).before).isDirectory(),
  }).toEqual({
    moved: "runner_live",
    said: 1,
    response: "echo: a",
    kept: true,
    oldStillReal: true,
  });
});

test("while a runner lives, a config merge that would keep a namesake waits: the runner reads the old path", async () => {
  rig = makeRig();
  const home = rig.base;
  const config = configPair(home);
  put(
    join(statePair(home).before, "threads", "t1", "runner.1.json"),
    JSON.stringify({ at: new Date(NOW).toISOString(), pid: 4242 }),
  );
  put(join(config.before, "links.json"), "old");
  put(join(config.before, "access.json"), "{}");
  put(join(config.now, "links.json"), "new");
  const held = depsWith({}, true);

  await moveFolders(home, held.deps);
  const heldAccess = existsSync(join(config.before, "access.json"));
  const later = depsWith({}, false);
  await moveFolders(home, later.deps);

  expect({
    heldAccess,
    heldSaid: held.said.filter((line) => line.includes(config.before)).length,
    movedLater: existsSync(join(config.now, "access.json")),
    keptLater: readFileSync(join(config.before, "links.json"), "utf8"),
  }).toEqual({ heldAccess: true, heldSaid: 1, movedLater: true, keptLater: "old" });
});

test("a config folder that empties merges while a runner of the state folder lives: its old path stays a link", async () => {
  rig = makeRig();
  const home = rig.base;
  put(join(statePair(home).before, "threads", "t1", "runner.1.json"), released);
  put(join(configPair(home).before, "links.json"), "old");
  put(join(configPair(home).now, "drivers", "b.ts"), "b");
  const { deps } = depsWith({}, true);
  put(
    join(statePair(home).before, "threads", "t1", "runner.2.json"),
    JSON.stringify({ at: new Date(NOW).toISOString(), pid: 4242 }),
  );

  await moveFolders(home, deps);

  expect({
    links: readFileSync(join(configPair(home).now, "links.json"), "utf8"),
    config: linkOf(configPair(home).before),
    state: lstatSync(statePair(home).before).isDirectory(),
  }).toEqual({ links: "old", config: configPair(home).now, state: true });
});
