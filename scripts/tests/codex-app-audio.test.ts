import { expect, test } from "bun:test";
import { requireContent, textOf, type ContentBlock } from "../src/core/content/content.ts";
import { Refusal } from "../src/core/primitives/result.ts";
import { kit } from "../src/driver-kit/kit.ts";
import { StartRefused } from "../src/driver-kit/specs.ts";
import { surfacesOf } from "../src/driver-kit/surfaces.ts";
import { turnState } from "../src/drivers/codex-app/frames.ts";
import { appSpec } from "../src/drivers/codex-app/spec.ts";
import { naming } from "../src/drivers/codex-app/title.ts";
import { turnStart } from "../src/drivers/codex-app/wire.ts";
import { driver as codexDriver } from "../src/drivers/codex.ts";
import { context, input, THREAD, TURN } from "./support/fake-codex-app-child.ts";

const WAV = "UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQAAAAA=";
const JPEG = "/9j/4AAQSkZJRgABAQAAAQABAAD/2Q==";
const PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGAAAAAFAAEnx3GcAAAAAElFTkSuQmCC";

const mixed: readonly ContentBlock[] = [
  { type: "text", text: "[lead] watch and listen" },
  { type: "image", data: JPEG, mime_type: "image/jpeg" },
  { type: "audio", data: WAV, mime_type: "audio/wav" },
  { type: "image", data: PNG, mime_type: "image/png" },
  { type: "resource_link", uri: "file:///work/notes.md", name: "notes.md" },
  { type: "text", text: "then answer" },
];

const expected = [
  { type: "text", text: "[lead] watch and listen", text_elements: [] },
  { type: "image", url: `data:image/jpeg;base64,${JPEG}` },
  { type: "audio", url: `data:audio/wav;base64,${WAV}` },
  { type: "image", url: `data:image/png;base64,${PNG}` },
  { type: "text", text: "file:///work/notes.md", text_elements: [] },
  { type: "text", text: "then answer", text_elements: [] },
];

const spec = () =>
  appSpec(
    { kind: "own" },
    context(),
    { id: "codex", label: "codex", locate: () => "codex" },
    naming(undefined),
  );

const running = { ...turnState("t0001", THREAD), turn_id: TURN };

const steerOf = (content: readonly ContentBlock[]) =>
  spec().steer?.({ id: "s1", text: "steer", content }, running);

test("turn/start sends every block in order, audio and frames inline as data URLs", () => {
  const frame = turnStart("1", THREAD, { ...input, content: mixed }, undefined);

  expect(frame["params"]).toMatchObject({ threadId: THREAD, input: expected });
});

test("text and links alone still go as the message, one text item", () => {
  const content: ContentBlock[] = [
    { type: "text", text: "read" },
    { type: "resource_link", uri: "file:///work/notes.md", name: "notes.md" },
  ];
  const one = (turn: typeof input) => turnStart("1", THREAD, turn, undefined)["params"];

  expect(one(input)).toMatchObject({ input: [{ type: "text", text: "go", text_elements: [] }] });
  expect(one({ ...input, message: textOf(content), content })).toMatchObject({
    input: [{ type: "text", text: "read\n\nfile:///work/notes.md", text_elements: [] }],
  });
});

test("an audio type that could reach the data URL's header is refused before anything is sent", () => {
  for (const mime_type of [
    "audio/wav;base64,AAAA",
    "audio/wav,x",
    "audio/wav; codecs=1",
    "image/png",
    "audio/",
    "audio/wav\n",
  ]) {
    const content: ContentBlock[] = [{ type: "audio", data: WAV, mime_type }];
    expect(() => turnStart("1", THREAD, { ...input, content }, undefined)).toThrow(StartRefused);
  }
});

test("silent frames alone go as image items, with no empty text item", () => {
  const content: ContentBlock[] = [
    { type: "image", data: JPEG, mime_type: "image/jpeg" },
    { type: "image", data: PNG, mime_type: "image/webp" },
  ];
  const frame = turnStart("1", THREAD, { ...input, message: "", content }, undefined);

  expect(frame["params"]).toMatchObject({
    input: [
      { type: "image", url: `data:image/jpeg;base64,${JPEG}` },
      { type: "image", url: `data:image/webp;base64,${PNG}` },
    ],
  });
});

test("an image type outside jpeg, png and webp is refused before anything is sent", () => {
  for (const mime_type of [
    "image/svg+xml",
    "image/gif",
    "image/png;base64,AAAA",
    "image/jpeg,x",
    "image/png; q=1",
    "IMAGE/PNG",
    "image/png\n",
    "audio/wav",
    "text/html",
    "",
  ]) {
    const content: ContentBlock[] = [{ type: "image", data: PNG, mime_type }];
    expect(() => turnStart("1", THREAD, { ...input, content }, undefined)).toThrow(StartRefused);
  }
});

test("an image given only as a URL is refused, so codex never fetches one itself", () => {
  const content: ContentBlock[] = [
    { type: "image", uri: "https://example.com/frame.png", mime_type: "image/png" },
  ];

  expect(() => turnStart("1", THREAD, { ...input, content }, undefined)).toThrow(
    "content[0] has no data",
  );
});

test("a block codex does not take is refused, never dropped", () => {
  const content: ContentBlock[] = [
    { type: "text", text: "look" },
    { type: "resource", resource: { uri: "file:///work/notes.md", text: "notes" } },
  ];

  expect(() => turnStart("1", THREAD, { ...input, content }, undefined)).toThrow(
    "content[1] is a resource block",
  );
});

test("a steer carries its blocks in order, audio and frames included", () => {
  const exchange = steerOf(mixed);

  expect(exchange?.send).toEqual({
    id: "s1",
    method: "turn/steer",
    params: { threadId: THREAD, expectedTurnId: TURN, input: expected },
  });
});

test("a steer codex cannot take is declined, so it is queued as a turn instead of losing a block", () => {
  expect(steerOf([{ type: "audio", data: WAV, mime_type: "audio/wav;x=1" }])).toBeUndefined();
  expect(steerOf([{ type: "image", data: PNG, mime_type: "image/svg+xml" }])).toBeUndefined();
});

test("a silent steer of frames alone goes as image items", () => {
  const exchange = steerOf([{ type: "image", data: JPEG, mime_type: "image/jpeg" }]);

  expect(exchange?.send).toMatchObject({
    params: { input: [{ type: "image", url: `data:image/jpeg;base64,${JPEG}` }] },
  });
});

test("both app-server surfaces take audio and images and exec still refuses them", () => {
  const surfaces = surfacesOf(codexDriver(kit));
  const byId = (id: string) => {
    const surface = surfaces.find((each) => each.id === id);
    if (surface === undefined) throw new Error(`no ${id} surface`);
    return { id: "codex", capabilities: surface.capabilities };
  };

  for (const block of [
    { type: "audio", data: WAV, mime_type: "audio/wav" },
    { type: "image", data: JPEG, mime_type: "image/jpeg" },
  ]) {
    const prompt = { message: "", content: [block] };
    expect(() => requireContent(byId("app-server"), prompt)).not.toThrow();
    expect(() => requireContent(byId("app-server-own"), prompt)).not.toThrow();
    expect(() => requireContent(byId("exec"), prompt)).toThrow(Refusal);
  }
});
