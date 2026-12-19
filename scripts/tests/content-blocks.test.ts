import { expect, test } from "bun:test";
import {
  BLOCK_BYTES,
  MESSAGE_BYTES,
  parseContent,
  textOf,
  type ContentBlock,
} from "../src/core/content/content.ts";
import { Refusal } from "../src/core/primitives/result.ts";
import { capabilitiesProblem, requireCapability } from "../src/driver-kit/capabilities.ts";

// Content blocks as a call hands them over (plan section 5.7, seam S5): the union is read whole,
// every block is held to 5 MiB decoded and a message to 20 MiB, and a block the surface does not
// list is refused by its capabilities.

const PNG = Buffer.from("not really a png").toString("base64");
const image: ContentBlock = { type: "image", data: PNG, mime_type: "image/png" };
const link: ContentBlock = { type: "resource_link", uri: "file:///work/a.png", name: "a.png" };

const refused = (run: () => unknown): Refusal["body"] => {
  try {
    run();
  } catch (error) {
    if (error instanceof Refusal) return error.body;
    throw error;
  }
  throw new Error("not refused");
};

const base64Of = (bytes: number): string => Buffer.alloc(bytes, 7).toString("base64");

test("every known block and an unknown one are taken whole", () => {
  const blocks: ContentBlock[] = [
    { type: "text", text: "look", annotations: { priority: 1 } },
    image,
    { type: "audio", data: PNG, mime_type: "audio/wav" },
    { ...link, mime_type: "image/png", size: 16, title: "A", description: "the picture" },
    { type: "resource", resource: { uri: "file:///work/a.txt", text: "hello" } },
    { type: "resource", resource: { uri: "file:///work/b.bin", blob: PNG, mime_type: "x/y" } },
    { type: "_vendor_block", anything: { at: ["all"] } },
  ];

  expect(parseContent(blocks)).toEqual(blocks);
});

test.each([
  [[], "content must be a non-empty list of content blocks."],
  [[{ text: "no type" }], "content[0].type must be a non-empty string."],
  [[{ type: "text" }], "content[0].text must be a string."],
  [[{ type: "image", data: PNG }], "content[0].mime_type must be a string."],
  [
    [{ type: "image", data: "not base64!", mime_type: "image/png" }],
    "content[0].data must be base64.",
  ],
  [[link, { type: "resource_link", uri: "file:///b" }], "content[1].name must be a string."],
  [[{ ...link, size: -1 }], "content[0].size must be an integer of at least 0."],
  [
    [{ type: "resource", resource: { uri: "file:///a" } }],
    "content[0].resource must hold text or blob.",
  ],
  [
    [{ type: "resource", resource: { uri: "file:///a", text: "t", blob: PNG } }],
    "content[0].resource must hold text or blob.",
  ],
  [[{ type: "text", text: "  " }], "content must hold text or a block other than text."],
])("a malformed content list is refused: %j", (blocks, message) => {
  expect(refused(() => parseContent(blocks))).toMatchObject({ code: "invalid_arguments", message });
});

test("a blank caption beside an image is taken, and its text is the caption as given", () => {
  const blank: ContentBlock[] = [{ type: "text", text: "  " }, image];

  expect(parseContent(blank)).toEqual(blank);
  expect(textOf(blank)).toBe("  ");
});

test("a block is held to 5 MiB decoded and the whole message to 20 MiB", () => {
  expect(BLOCK_BYTES).toBe(5 * 1024 * 1024);
  expect(MESSAGE_BYTES).toBe(20 * 1024 * 1024);
  const at = (bytes: number): ContentBlock => ({ ...image, data: base64Of(bytes) });

  expect(parseContent([at(BLOCK_BYTES)])).toHaveLength(1);
  expect(refused(() => parseContent([link, at(BLOCK_BYTES + 1)]))).toMatchObject({
    code: "message_too_large",
    next_action: expect.stringContaining("resource_link"),
    details: { index: 1, type: "image", bytes: BLOCK_BYTES + 1, limit: BLOCK_BYTES },
  });
  const blob: ContentBlock = {
    type: "resource",
    resource: { uri: "file:///a", blob: base64Of(BLOCK_BYTES + 1) },
  };
  expect(refused(() => parseContent([blob]))).toMatchObject({
    code: "message_too_large",
    details: { index: 0, bytes: BLOCK_BYTES + 1 },
  });
  const four = [at(BLOCK_BYTES), at(BLOCK_BYTES), at(BLOCK_BYTES), at(BLOCK_BYTES)];
  expect(parseContent(four)).toHaveLength(4);
  expect(refused(() => parseContent([...four, { type: "text", text: "x" }]))).toMatchObject({
    code: "message_too_large",
    next_action: expect.stringContaining("resource_link"),
    details: { bytes: MESSAGE_BYTES + 1, limit: MESSAGE_BYTES },
  });
});

test("the text of the blocks is their text and links, apart, and keeps the text limit", () => {
  expect(textOf([{ type: "text", text: "look" }, image, link])).toBe("look\n\nfile:///work/a.png");
  expect(textOf([image])).toBe("");
  expect(refused(() => parseContent([{ type: "text", text: "x".repeat(32_769) }]))).toMatchObject({
    code: "message_too_large",
  });
});

const base = {
  steer: false,
  resume: true,
  fork: false,
  structured_output: "prompted",
  usage: "tokens",
  presets: ["full-access"],
  reasoning: ["low"],
  handover: "index",
  models: "free",
  placement: "local",
} as const;

test("a surface lists the block types it takes beyond text and resource links", () => {
  expect(capabilitiesProblem({ ...base, content: ["image", "audio", "resource"] })).toBeUndefined();
  expect(capabilitiesProblem({ ...base, content: "image" })).toBe(
    "capabilities.content is not absent or a list of block types other than text and resource_link",
  );
  expect(capabilitiesProblem({ ...base, content: ["text"] })).toBe(
    "capabilities.content is not absent or a list of block types other than text and resource_link",
  );
  const capable = { id: "plain", capabilities: base };
  expect(() =>
    requireCapability(capable, { kind: "content", type: "resource_link" }),
  ).not.toThrow();
  expect(
    refused(() => requireCapability(capable, { kind: "content", type: "image" })),
  ).toMatchObject({
    code: "unsupported",
    next_action: expect.stringContaining("resource_link"),
    details: {
      harness: "plain",
      kind: "content",
      wanted: "image",
      supported: ["text", "resource_link"],
      reason: "content_unsupported",
    },
  });
});
