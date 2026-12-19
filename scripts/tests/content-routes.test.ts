import { afterEach, beforeEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { connect, type ThreadTools, type ToolAnswer } from "../sdk.ts";
import type { ContentBlock } from "../src/core/content/content.ts";
import { waitForFile } from "../src/core/disk/files.ts";
import { TurnId } from "../src/core/primitives/ids.ts";
import { turnFiles } from "../src/core/thread-store/slots.ts";
import { clientFor, ok, quiet, quietAll, testEnv, WAIT_MS } from "./support/client.ts";
import { makeRig, type Rig } from "./support/rig.ts";
import { exactFixture, FIXTURE_DEVICE } from "./support/thread-tools.ts";

// The routes a content block travels besides a queued turn: a steer sent through thread_send, a
// thread of omo's thread tools, which take text only, and a call to another machine, whose blocks
// are read at the call before anything travels.

const PNG = Buffer.from("not really a png").toString("base64");
const image: ContentBlock = { type: "image", data: PNG, mime_type: "image/png" };
const link: ContentBlock = { type: "resource_link", uri: "file:///work/a.png", name: "a.png" };

let rig: Rig;

beforeEach(() => {
  rig = makeRig();
});

afterEach(() => {
  rig.release();
  rig.dispose();
});

test("a steer sent as blocks keeps them on its request", async () => {
  rig.hold();
  const dir = await rig.thread({ mode: "rpc" });
  const thread = basename(dir);
  const client = clientFor(rig);
  try {
    ok(await client.thread_send({ thread, message: "first" }));
    expect(await waitForFile(rig.held, WAIT_MS)).toBe(true);
    const content = [{ type: "text", text: "and this" }, link];

    const steering = client.thread_send({ thread, content, delivery: "steer" });
    const steer = turnFiles(dir, TurnId("t0002")).steer;
    expect(await waitForFile(steer, WAIT_MS)).toBe(true);

    expect(JSON.parse(readFileSync(steer, "utf8"))).toMatchObject({
      message: "and this\n\nfile:///work/a.png",
      content,
    });
    // The stand-in answers a steer while the turn is held, and the runner settles it then: only
    // once its receipt says it reached the turn is the turn let go, or it could end first and the
    // steer become a turn of its own.
    const receipt = turnFiles(dir, TurnId("t0002")).receipt;
    expect(await waitForFile(receipt, WAIT_MS)).toBe(true);
    expect(JSON.parse(readFileSync(receipt, "utf8"))).toMatchObject({ delivery: "steer" });
    rig.release();
    ok(await steering);
    await quiet(client, thread);
    const offered = rig
      .fake()
      .filter((line) => line.kind === "stdin" && line.text.includes('"type":"steer"'))
      .map((line) => JSON.parse(line.text));
    expect(offered).toEqual([expect.objectContaining({ content })]);
  } finally {
    rig.release();
    await quiet(client, thread);
  }
});

const recordingTools = () => {
  const asked: string[] = [];
  const answer = (result: Record<string, unknown>): ToolAnswer => ({ details: { result } });
  const tools: ThreadTools = {
    callById: exactFixture(),
    thread_create: async (args) => {
      asked.push(`thread_create ${JSON.stringify(args["prompt"] ?? null)}`);
      const thread = "01a21400-0000-7000-8000-0000000000a1";
      return answer({ kind: "ok", thread: { thread, status: "idle", device: FIXTURE_DEVICE } });
    },
    thread_send: async (args) => {
      asked.push(`thread_send ${JSON.stringify(args["message"])}`);
      return answer({ kind: "ok", thread: args["thread"], turn_id: "t0002", delivery: "new_turn" });
    },
    thread_read: async () => answer({ kind: "ok", items: [], truncated: false }),
    thread_interrupt: async () => answer({ kind: "ok", interrupted: true }),
    thread_close: async () => answer({ kind: "ok", closed: true }),
    thread_list: async () => answer({ kind: "ok", threads: [] }),
  };
  return { tools, asked };
};

test("omo's thread tools get the text of the blocks, and a block omo does not take is refused before any call", async () => {
  const { tools, asked } = recordingTools();
  const client = connect({ env: testEnv(rig), home: rig.base, tools });
  const far = client.device("far-box");

  const pictured = await far.thread_create({ harness: "omo", name: "afar", content: [image] });
  ok(
    await far.thread_create({
      harness: "omo",
      name: "afar",
      content: [{ type: "text", text: "hi" }, link],
    }),
  );
  const sentImage = await client.thread_send({ thread: "afar", content: [image] });
  ok(await client.thread_send({ thread: "afar", content: [link] }));

  for (const refused of [pictured, sentImage]) {
    expect(refused).toMatchObject({
      kind: "error",
      error: { code: "unsupported", details: { kind: "content", wanted: "image" } },
    });
  }
  expect(asked).toEqual([
    'thread_create "hi\\n\\nfile:///work/a.png"',
    'thread_send "file:///work/a.png"',
  ]);
});

test("a call to another machine reads its blocks at the call", async () => {
  const client = clientFor(rig);
  try {
    const far = client.device("far-box");
    const bad = { type: "image", data: "not base64!", mime_type: "image/png" };

    const created = await far.thread_create({ harness: "echo", content: [bad] });
    const sent = await client.thread_send({
      thread: "far-box/00000000-0000-7000-8000-000000000001",
      content: [bad],
    });

    for (const refused of [created, sent]) {
      expect(refused).toMatchObject({
        kind: "error",
        error: { code: "invalid_arguments", message: "content[0].data must be base64." },
      });
    }
  } finally {
    await quietAll(client);
  }
});
