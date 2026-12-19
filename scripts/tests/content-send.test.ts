import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ContentBlock } from "../src/core/content/content.ts";
import { TurnId } from "../src/core/primitives/ids.ts";
import { promote } from "../src/core/turn-runner/inbox.ts";
import { openSteer, readSteer } from "../src/core/thread-store/steers.ts";
import { readTurns } from "../src/core/thread-store/turns.ts";
import { clientFor, ok, quiet, quietAll } from "./support/client.ts";
import { makeRig, type Rig } from "./support/rig.ts";

// thread_send and thread_create with content blocks (plan section 5.7, seam S5): a call names text
// or blocks, a block the surface does not take is refused before anything is queued, and the turn
// hands the blocks to the driver beside `message`, which holds their text.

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

// The echo test driver hands a turn with content to its fake as `{ message, content }` on stdin.
const stdins = () =>
  rig
    .fake()
    .filter((line) => line.kind === "stdin")
    .map((line) => line.text);

test("thread_send takes message or content, not both and not neither", async () => {
  const client = clientFor(rig);
  try {
    const { thread } = ok(await client.thread_create({ harness: "echo" })).thread;

    const both = await client.thread_send({ thread, message: "a", content: [link] });
    const neither = await client.thread_send({ thread });

    expect(both).toMatchObject({
      kind: "error",
      error: { code: "invalid_arguments", message: "Pass message or content, not both." },
    });
    expect(neither).toMatchObject({
      kind: "error",
      error: { code: "invalid_arguments", message: "Pass message or content." },
    });
  } finally {
    await quietAll(client);
  }
});

test("a block the surface does not take is refused before a turn is queued", async () => {
  const client = clientFor(rig);
  try {
    const { thread } = ok(await client.thread_create({ harness: "echo" })).thread;

    const sent = await client.thread_send({
      thread,
      content: [{ type: "text", text: "see" }, image],
    });

    expect(sent).toMatchObject({
      kind: "error",
      error: {
        code: "unsupported",
        details: { kind: "content", wanted: "image", reason: "content_unsupported" },
      },
    });
    const read = ok(await client.thread_read({ thread }));
    expect(read.thread.turns).toBe(0);
  } finally {
    await quietAll(client);
  }
});

test("text and a resource link reach a text-only harness as the message, and the blocks beside it", async () => {
  const client = clientFor(rig);
  try {
    const { thread } = ok(await client.thread_create({ harness: "echo" })).thread;
    const content = [{ type: "text", text: "look at" }, link];

    ok(await client.thread_send({ thread, content }));
    await quiet(client, thread);

    expect(stdins().map((text) => JSON.parse(text))).toEqual([
      { message: "look at\n\nfile:///work/a.png", content },
    ]);
  } finally {
    await quietAll(client);
  }
});

// `pictured`: the echo driver taking images, audio and embedded resources beside text and links.
const picturedClient = (content: readonly string[] = ["image", "audio", "resource"]) => {
  const drivers = join(rig.base, "drivers");
  mkdirSync(drivers, { recursive: true });
  writeFileSync(
    join(drivers, "pictured.ts"),
    [
      `import { driver as echo } from ${JSON.stringify(join(import.meta.dir, "support", "echo-driver.ts"))};`,
      "export const driver = (kit) => {",
      "  const base = echo(kit);",
      `  const capabilities = { ...base.capabilities, content: ${JSON.stringify(content)} };`,
      "  return { ...base, id: 'pictured', capabilities };",
      "};",
    ].join("\n"),
  );
  return clientFor(rig);
};

test("an image reaches a harness that takes images, from create and from send", async () => {
  const client = picturedClient();
  try {
    const skill = join(rig.base, "skills", "a-skill");
    mkdirSync(skill, { recursive: true });
    writeFileSync(join(skill, "SKILL.md"), "---\nname: a-skill\ndescription: d.\n---\n");
    const first = [{ type: "text", text: "first" }, image];
    const created = ok(
      await client.thread_create({ harness: "pictured", content: first, skills: ["a-skill"] }),
    );
    const { thread } = created.thread;
    await quiet(client, thread);
    ok(await client.thread_send({ thread, content: [image] }));
    await quiet(client, thread);

    const skills = `Activate these skills first and follow them: a-skill (${join(skill, "SKILL.md")}).`;
    expect(stdins().map((text) => JSON.parse(text))).toEqual([
      {
        message: `${skills}\n\nfirst`,
        content: [{ type: "text", text: skills }, ...first],
      },
      { message: "", content: [image] },
    ]);
  } finally {
    await quietAll(client);
  }
});

test("thread_create takes prompt or content, and refuses a block no surface takes", async () => {
  const client = clientFor(rig);
  try {
    const both = await client.thread_create({ harness: "echo", prompt: "a", content: [link] });
    const lacking = await client.thread_create({ harness: "echo", content: [image] });

    expect(both).toMatchObject({
      kind: "error",
      error: { code: "invalid_arguments", message: "Pass prompt or content, not both." },
    });
    expect(lacking).toMatchObject({
      kind: "error",
      error: { code: "unsupported", details: { wanted: "image", reason: "content_unsupported" } },
    });
  } finally {
    await quietAll(client);
  }
});

test("a steer keeps its blocks, and the turn it becomes carries them", async () => {
  const dir = await rig.thread({ mode: "print" });
  const content: ContentBlock[] = [{ type: "text", text: "and this" }, image];
  const { slot } = await openSteer(dir, {
    target: TurnId("t0001"),
    message: "and this",
    content,
  });

  const steer = await readSteer(dir, slot);
  expect(steer?.request.content).toEqual(content);
  if (steer === undefined) throw new Error("no steer");
  await promote(dir, steer, "m1");

  const turn = (await readTurns(dir)).states.find((state) => state.request.turn_id === slot);
  expect(turn?.request).toMatchObject({ message: "and this", content });
});

test("a prompted schema request follows the blocks as one more text block", async () => {
  const client = clientFor(rig);
  try {
    const json_schema = { type: "object" };
    const { thread } = ok(await client.thread_create({ harness: "echo", json_schema })).thread;

    ok(await client.thread_send({ thread, content: [link] }));
    await quiet(client, thread);

    const [sent] = stdins().map((text) => JSON.parse(text));
    expect(sent.content.slice(0, 1)).toEqual([link]);
    expect(sent.content.at(-1)).toEqual({
      type: "text",
      text: expect.stringContaining('"object"'),
    });
    expect(sent.message).toStartWith("file:///work/a.png\n\nAnswer with one JSON value");
  } finally {
    await quietAll(client);
  }
});

// An extension block (a type that begins with `_`) goes to a surface that lists `other`, from the
// create's surface choice as from a send; a type without `_` is ACP's own and needs its own name.
test("an extension block reaches a surface listing other, from create and from send", async () => {
  const client = picturedClient(["other"]);
  try {
    const widget = { type: "_x_widget", some_key: { inner_key: 1 } };
    const created = ok(
      await client.thread_create({
        harness: "pictured",
        content: [{ type: "text", text: "a" }, widget],
      }),
    );
    const bare = await client.thread_create({
      harness: "pictured",
      content: [{ type: "x_widget", some_key: 1 }],
    });
    const echoed = ok(await client.thread_create({ harness: "echo" })).thread.thread;
    const refused = await client.thread_send({ thread: echoed, content: [widget] });

    await quiet(client, created.thread.thread);
    expect(stdins().map((text) => JSON.parse(text))).toEqual([
      { message: "a", content: [{ type: "text", text: "a" }, widget] },
    ]);
    expect(bare).toMatchObject({
      kind: "error",
      error: {
        code: "unsupported",
        details: { wanted: "x_widget", reason: "content_unsupported" },
      },
    });
    expect(refused).toMatchObject({
      kind: "error",
      error: {
        code: "unsupported",
        next_action: "Use a surface whose capabilities.content lists other, such as acp-v2.",
      },
    });
  } finally {
    await quietAll(client);
  }
});
