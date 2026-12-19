import { afterEach, beforeEach, expect, test } from "bun:test";
import { join } from "node:path";
import { connect, type Harness } from "../sdk.ts";
import { isRecord } from "../src/core/disk/files.ts";
import type { HarnessEvent, Surface } from "../src/driver-kit/contract.ts";
import { parseFrame } from "../src/driver-kit/frames.ts";
import { kit } from "../src/driver-kit/kit.ts";
import type { Frame } from "../src/driver-kit/specs.ts";
import { appServerSurfaces } from "../src/drivers/codex-app/surfaces.ts";
import { ok, quiet, quietAll, testEnv } from "./support/client.ts";
import {
  answered,
  completed,
  context,
  input,
  ioWith,
  methodsSent,
  opening,
  reply,
  THREAD,
  TURN,
} from "./support/fake-codex-app-child.ts";
import { makeRig, type Rig } from "./support/rig.ts";
import { scriptedChild } from "./support/scripted-rpc.ts";

const FAKE_APP = join(import.meta.dir, "support", "fake-codex-app-server.ts");
const FAKE_EXEC = join(import.meta.dir, "support", "fake-codex.ts");

let rig: Rig;
let client: Harness;

beforeEach(() => {
  rig = makeRig();
});

afterEach(async () => {
  rig.release();
  await quietAll(client);
  rig.dispose();
});

const connectWith = (fake: string): Harness =>
  connect({ env: testEnv(rig), home: rig.base, bins: { codex: fake } });

// The requests the fake server read, in order, as frames.
const requests = (): Frame[] =>
  rig.fake().flatMap((line) => {
    if (line.kind !== "stdin" || typeof line.text !== "string") return [];
    const frame = parseFrame(line.text);
    return frame === undefined || frame["method"] === undefined ? [] : [frame];
  });

const surfaceOf = (id: string): Surface => {
  const found = appServerSurfaces(kit).find((surface) => surface.id === id);
  if (found === undefined) throw new Error(`no ${id} surface`);
  return found;
};

// A server that opens the thread, answers thread/name/set with `named`, and completes each turn.
const server = (named: (frame: Frame) => Frame) =>
  scriptedChild((frame, out) => {
    if (opening(frame, out)) return;
    if (frame["method"] === "thread/name/set") out(named(frame));
    if (frame["method"] === "turn/start") {
      out(reply(frame, { turn: { id: TURN, status: "inProgress", items: [] } }));
      out(answered("done"));
      out(completed("completed"));
    }
  });

const titleInfo = (events: readonly HarnessEvent[]): unknown[] =>
  events.flatMap((event) =>
    event.type === "vocabulary" && event.event.kind === "info" ? [event.event["title"]] : [],
  );

test("a name given at create titles the codex thread before its first turn, and a rename titles it again", async () => {
  client = connectWith(FAKE_APP);
  const { thread } = ok(
    await client.thread_create({
      harness: "codex",
      surface: "app-server-own",
      name: "kiwi probe",
      prompt: "a",
    }),
  ).thread;
  await quiet(client, thread);
  const session = ok(await client.thread_read({ thread })).thread.session_id ?? "";
  ok(await client.thread_send({ thread, message: "b" }));
  await quiet(client, thread);
  ok(await client.thread_rename({ thread, name: "kiwi renamed" }));
  ok(await client.thread_send({ thread, message: "c" }));
  await quiet(client, thread);

  const sent = requests().filter((frame) => String(frame["method"]).match(/^(thread|turn)\//));
  expect(sent.map((frame) => frame["method"])).toEqual([
    "thread/start",
    "thread/name/set",
    "turn/start",
    "thread/resume",
    "turn/start",
    "thread/resume",
    "thread/name/set",
    "turn/start",
  ]);
  expect(
    sent.filter((frame) => frame["method"] === "thread/name/set").map((frame) => frame["params"]),
  ).toEqual([
    { threadId: session, name: "kiwi probe" },
    { threadId: session, name: "kiwi renamed" },
  ]);
}, 60_000);

test.each(["app-server", "app-server-own"])(
  "on %s the name is set right after the thread opens and told once the turn succeeds",
  async (surface) => {
    const events: HarnessEvent[] = [];
    const child = server((frame) => reply(frame, {}));

    const outcome = await surfaceOf(surface)
      .open({ ...context(), title: "kiwi" })
      .run(input, ioWith(child, { emit: (event) => events.push(event) }));

    expect(outcome.status).toBe("success");
    expect(methodsSent(child)).toEqual([
      "initialize",
      "initialized",
      "thread/start",
      "thread/name/set",
      "turn/start",
    ]);
    const named = child.sent.find((frame) => frame["method"] === "thread/name/set");
    expect(named?.["params"]).toEqual({ threadId: THREAD, name: "kiwi" });
    expect(titleInfo(events)).toEqual(["kiwi"]);
  },
);

test("a refused thread/name/set leaves the turn successful and says why in a notice", async () => {
  const events: HarnessEvent[] = [];
  const child = server((frame) => ({
    id: frame["id"],
    error: { code: -32600, message: "names are switched off" },
  }));

  const outcome = await surfaceOf("app-server-own")
    .open({ ...context(), title: "kiwi" })
    .run(input, ioWith(child, { emit: (event) => events.push(event) }));

  expect(outcome).toMatchObject({ status: "success", response: "done" });
  expect(titleInfo(events)).toEqual([]);
  const notices = events.flatMap((event) => (event.type === "notice" ? [event.text] : []));
  expect(notices).toEqual([expect.stringContaining("names are switched off")]);
});

test("an exec thread runs with its name and rename, and nothing names its codex session", async () => {
  client = connectWith(FAKE_EXEC);
  const { thread } = ok(
    await client.thread_create({
      harness: "codex",
      surface: "exec",
      name: "kiwi probe",
      prompt: "a",
    }),
  ).thread;
  await quiet(client, thread);
  ok(await client.thread_rename({ thread, name: "kiwi renamed" }));
  ok(await client.thread_send({ thread, message: "b" }));
  await quiet(client, thread);

  const read = ok(await client.thread_read({ thread }));
  expect(read.turn?.status).toBe("success");
  const told = JSON.stringify(rig.fake().filter((line) => isRecord(line)));
  expect(told).not.toContain("kiwi");
}, 60_000);
