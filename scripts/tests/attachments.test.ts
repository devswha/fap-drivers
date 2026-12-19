import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { attachmentLinks, attachmentType } from "../src/core/content/attachments.ts";
import { promptOf, requiredPrompt, type ContentBlock } from "../src/core/content/content.ts";
import { Refusal } from "../src/core/primitives/result.ts";
import { StartRefused, type Ask, type Frame } from "../src/driver-kit/specs.ts";
import { turnState } from "../src/drivers/codex-app/frames.ts";
import { attachesVideo, codexInput } from "../src/drivers/codex-app/input.ts";
import { appSpec } from "../src/drivers/codex-app/spec.ts";
import { naming } from "../src/drivers/codex-app/title.ts";
import { videoToolListed } from "../src/drivers/codex-app/video-tool.ts";
import {
  context,
  input,
  THREAD,
  TURN,
  open,
  opening,
  reply as appReply,
  completed,
  ioWith,
  methodsSent,
} from "./support/fake-codex-app-child.ts";
import { scriptedChild } from "./support/scripted-rpc.ts";

// Attachments (sisyphuslabs/fap-drivers#47): a call's files become links, and the codex
// app-server driver hands each link to codex the way codex takes that kind of file.

const dir = mkdtempSync(join(tmpdir(), "attachments-"));
const file = (name: string): string => {
  const path = join(dir, name);
  writeFileSync(path, "x");
  return path;
};
const mp4 = file("clip one.mp4");
const webm = file("take.webm");
const png = file("card.png");
const wav = file("note.wav");
const pdf = file("spec.pdf");

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

const refusal = (run: () => unknown): string => {
  try {
    run();
  } catch (error) {
    if (error instanceof Refusal) return `${error.body.code}: ${error.body.message}`;
    throw error;
  }
  throw new Error("not refused");
};

const link = (path: string, name: string, mime_type: string) => ({
  type: "resource_link" as const,
  uri: pathToFileURL(path).href,
  name,
  mime_type,
});

test("attachments follow the text as links typed by their extension", () => {
  expect(attachmentType("/a/B.MP4")).toBe("video/mp4");
  expect(attachmentType("/a/notes")).toBe("application/octet-stream");
  expect(promptOf("prompt", "watch", undefined, [mp4, pdf])?.content).toEqual([
    { type: "text", text: "watch" },
    link(mp4, "clip one.mp4", "video/mp4"),
    link(pdf, "spec.pdf", "application/octet-stream"),
  ]);
  const blocks: ContentBlock[] = [{ type: "text", text: "listen" }];
  expect(requiredPrompt(undefined, blocks, [wav]).content).toEqual([
    ...blocks,
    link(wav, "note.wav", "audio/wav"),
  ]);
});

test("a path that is not an absolute regular file, or too many, is refused", () => {
  expect(refusal(() => attachmentLinks(["clip.mp4"], true))).toContain("absolute path");
  expect(refusal(() => attachmentLinks([join(dir, "gone.mp4")], true))).toContain(
    "not a regular file",
  );
  expect(refusal(() => attachmentLinks([dir], true))).toContain("not a regular file");
  expect(refusal(() => attachmentLinks([], true))).toContain("1 to 20");
  expect(refusal(() => attachmentLinks(Array<string>(21).fill(mp4), true))).toContain("1 to 20");
  expect(refusal(() => promptOf("prompt", undefined, undefined, [mp4]))).toContain(
    "attachments go with prompt or content",
  );
});

test("a call that travels reads the shape only; the files are checked where the thread runs", () => {
  const far = "/only/on/the/device.mp4";

  expect(attachmentLinks([far], false)).toEqual([link(far, "device.mp4", "video/mp4")]);
  expect(refusal(() => attachmentLinks([far], true))).toContain("not a regular file");
});

const sent = (attachments: readonly string[], text = "look"): Frame[] => {
  const prompt = requiredPrompt(text, undefined, attachments);
  const made = codexInput(prompt);
  if ("problem" in made) throw new Error(made.problem);
  return made.input;
};

test("codex gets a video as one Video Understanding mention and the path, never as frames", () => {
  const items = sent([mp4, webm]);

  expect(items.map((item) => item["type"])).toEqual(["text", "mention", "text", "text"]);
  expect(items[1]).toEqual({
    type: "mention",
    name: "Video Understanding",
    path: "app://connector_openai_video_tool",
  });
  expect(String(items[2]?.["text"])).toContain(`Attached video: ${mp4}`);
  expect(String(items[3]?.["text"])).toContain(`Attached video: ${webm}`);
});

test("codex gets images and audio as local inputs and any other file as its link, in order", () => {
  expect(sent([png, wav, pdf])).toEqual([
    { type: "text", text: "look", text_elements: [] },
    { type: "localImage", path: png },
    { type: "localAudio", path: wav },
    { type: "text", text: pathToFileURL(pdf).href, text_elements: [] },
  ]);
  expect(sent([pdf])).toEqual([
    { type: "text", text: `look\n\n${pathToFileURL(pdf).href}`, text_elements: [] },
  ]);
});

const answering =
  (reply: Frame | "never"): Ask =>
  (build) => {
    const exchange = build("q1");
    expect(exchange.send).toMatchObject({
      method: "mcpServerStatus/list",
      params: {
        threadId: THREAD,
        serverName: "codex_apps",
        connectorId: "connector_openai_video_tool",
      },
    });
    return reply === "never" ? new Promise<Frame>(() => {}) : Promise.resolve(reply);
  };

const listing = (tools: Record<string, unknown>): Frame => ({
  id: "q1",
  result: { data: [{ name: "codex_apps", tools }] },
});

test("Video Understanding is listed only when codex_apps names video_view", async () => {
  const view = { "video_understanding.video_view": {} };

  expect(await videoToolListed(answering(listing(view)), THREAD)).toBe(true);
  expect(await videoToolListed(answering(listing({ "drive.search": {} })), THREAD)).toBe(false);
  expect(await videoToolListed(answering({ id: "q1", error: { message: "no" } }), THREAD)).toBe(
    false,
  );
  expect(await videoToolListed(answering("never"), THREAD, 5)).toBe(false);
});

const spec = () => {
  const made = appSpec(
    { kind: "own" },
    { ...context(), session: { id: THREAD } },
    { id: "codex", label: "codex", locate: () => "codex" },
    naming(undefined),
  );
  if (made.admit === undefined) throw new Error("the app-server spec admits no turn");
  return { ...made, admit: made.admit };
};

test("a video turn on a thread without Video Understanding is refused, and others are not asked", async () => {
  const video = requiredPrompt("watch", undefined, [mp4]);
  const unasked: Ask = () => Promise.reject(new Error("asked"));

  expect(attachesVideo(video)).toBe(true);
  const refused = spec().admit({ ...input, ...video }, answering(listing({})));
  await expect(refused).rejects.toBeInstanceOf(StartRefused);
  await expect(refused).rejects.toThrow("Video Understanding is unavailable");
  await spec().admit({ ...input, ...requiredPrompt("see", undefined, [png]) }, unasked);
  await spec().admit(input, unasked);
});

test("a video steers a running turn only once the thread is known to list the tool", async () => {
  const video = requiredPrompt("watch", undefined, [mp4]);
  const running = { ...turnState("t0001", THREAD), turn_id: TURN };
  const steer = { id: "s1", text: video.message, ...video };
  const made = spec();

  expect(made.steer?.(steer, running)).toBeUndefined();
  const view = listing({ "video_understanding.video_view": {} });
  await made.admit({ ...input, ...video }, answering(view));
  expect(made.steer?.(steer, running)?.send).toMatchObject({
    method: "turn/steer",
    params: { input: [{ type: "text" }, { type: "mention" }, { type: "text" }] },
  });
});

for (const probe of ["allowed", "refused", "silent"] as const) {
  test(`interrupt during video admission prevents dispatch even when the probe is ${probe}`, async () => {
    const asked = Promise.withResolvers<Frame>();
    const cut = new AbortController();
    const child = scriptedChild((frame, out) => {
      if (opening(frame, out)) return;
      if (frame["method"] === "mcpServerStatus/list") asked.resolve(frame);
      if (frame["method"] === "turn/start") {
        out(appReply(frame, { turn: { id: TURN, status: "inProgress", items: [] } }));
        out(completed("completed"));
      }
    });
    const conversation = open({ kind: "own" });
    const running = conversation.run(
      { ...input, ...requiredPrompt("watch", undefined, [mp4]) },
      ioWith(child, { interrupted: cut.signal }),
    );
    const query = await asked.promise;
    const answer = () =>
      child.out({
        ...listing(probe === "refused" ? {} : { "video_understanding.video_view": {} }),
        id: query["id"],
      });
    cut.abort();
    if (probe !== "silent") answer();
    const outcome = await Promise.race([
      running,
      new Promise<"waiting">((resolve) => setImmediate(() => resolve("waiting"))),
    ]);
    if (probe === "silent") answer();
    try {
      await running;
      expect(methodsSent(child)).not.toContain("turn/start");
      expect(methodsSent(child)).not.toContain("turn/interrupt");
      expect(outcome).toMatchObject({ status: "interrupted", undispatched: true });
      const next = await conversation.run({ ...input, turn_id: "t0002" }, ioWith(child));
      expect(next.status).toBe("success");
      expect(methodsSent(child).filter((method) => method === "turn/start")).toHaveLength(1);
    } finally {
      await conversation.close();
    }
  });
}
