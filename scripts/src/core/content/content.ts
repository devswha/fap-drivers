import {
  CONTENT_BASELINE,
  requireCapability,
  type Capabilities,
} from "../../driver-kit/capabilities.ts";
import { isRecord, type Json } from "../disk/files.ts";
import { attachmentLinks } from "./attachments.ts";
import { Refusal } from "../primitives/result.ts";

// A message as content blocks: the ACP union with FAP's snake_case field names. A block of a type
// this host does not know is kept whole, and only a surface that lists its type takes it.

type Common = { readonly annotations?: Json; readonly _meta?: Json };

export type TextBlock = Common & { readonly type: "text"; readonly text: string };
export type ImageBlock = Common & {
  readonly type: "image";
  readonly data: string;
  readonly mime_type: string;
  readonly uri?: string;
};
export type AudioBlock = Common & {
  readonly type: "audio";
  readonly data: string;
  readonly mime_type: string;
};
export type ResourceLinkBlock = Common & {
  readonly type: "resource_link";
  readonly uri: string;
  readonly name: string;
  readonly mime_type?: string;
  readonly size?: number;
  readonly title?: string;
  readonly description?: string;
};
export type EmbeddedResource = {
  readonly uri: string;
  readonly mime_type?: string;
  readonly _meta?: Json;
} & ({ readonly text: string } | { readonly blob: string });
export type ResourceBlock = Common & {
  readonly type: "resource";
  readonly resource: EmbeddedResource;
};
export type OpaqueBlock = Json & { readonly type: string };

export type ContentBlock =
  | TextBlock
  | ImageBlock
  | AudioBlock
  | ResourceLinkBlock
  | ResourceBlock
  | OpaqueBlock;

/** What a turn is asked: the text a harness reads, and the blocks it came from, if any. */
export type Prompt = { readonly message: string; readonly content?: readonly ContentBlock[] };

export const BLOCK_BYTES = 5 * 1024 * 1024;
export const MESSAGE_BYTES = 20 * 1024 * 1024;

const MAX_MESSAGE_BYTES = 32_768;

export const checkMessage = (message: string): string => {
  if (message.trim() === "") {
    throw new Refusal("invalid_arguments", "message must be a non-empty string.");
  }
  return withinTextLimit(message);
};

const withinTextLimit = (message: string): string => {
  const bytes = Buffer.byteLength(message);
  if (bytes <= MAX_MESSAGE_BYTES) return message;
  throw new Refusal("message_too_large", `The message is ${bytes} bytes; the limit is 32768.`, {
    next_action: "Write the long part to a file and name the file in the message.",
  });
};

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;
const TOO_LARGE_NEXT =
  "Put the file on the thread's machine and send a resource_link block naming it.";

const invalid = (message: string): Refusal => new Refusal("invalid_arguments", message);

const text = (block: Json, at: string, name: string): string => {
  const value = block[name];
  if (typeof value !== "string") throw invalid(`${at}.${name} must be a string.`);
  return value;
};

const optionalText = (block: Json, at: string, name: string): void => {
  if (block[name] !== undefined) text(block, at, name);
};

const optionalObject = (block: Json, at: string, name: string): void => {
  if (block[name] !== undefined && !isRecord(block[name])) {
    throw invalid(`${at}.${name} must be an object.`);
  }
};

const decodedBytes = (block: Json, at: string, name: string): number => {
  const data = text(block, at, name);
  if (data.length % 4 !== 0 || !BASE64.test(data)) throw invalid(`${at}.${name} must be base64.`);
  const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
  return (data.length / 4) * 3 - padding;
};

const utf8 = (value: string): number => Buffer.byteLength(value);

const resourceBytes = (block: Json, at: string): number => {
  const resource = block["resource"];
  if (!isRecord(resource)) throw invalid(`${at}.resource must be an object.`);
  const where = `${at}.resource`;
  text(resource, where, "uri");
  optionalText(resource, where, "mime_type");
  optionalObject(resource, where, "_meta");
  const hasText = resource["text"] !== undefined;
  if (hasText === (resource["blob"] !== undefined)) {
    throw invalid(`${where} must hold text or blob.`);
  }
  return hasText ? utf8(text(resource, where, "text")) : decodedBytes(resource, where, "blob");
};

const linkBytes = (block: Json, at: string): number => {
  text(block, at, "uri");
  text(block, at, "name");
  for (const name of ["mime_type", "title", "description"]) optionalText(block, at, name);
  const size = block["size"];
  if (size !== undefined && !(Number.isInteger(size) && typeof size === "number" && size >= 0)) {
    throw invalid(`${at}.size must be an integer of at least 0.`);
  }
  return utf8(JSON.stringify(block));
};

// The bytes a block stands for once decoded: its text, its data, or for a link or a block of an
// unknown type its JSON.
const bytesOf = (block: Json, type: string, at: string): number => {
  switch (type) {
    case "text":
      return utf8(text(block, at, "text"));
    case "image":
      text(block, at, "mime_type");
      optionalText(block, at, "uri");
      return decodedBytes(block, at, "data");
    case "audio":
      text(block, at, "mime_type");
      return decodedBytes(block, at, "data");
    case "resource_link":
      return linkBytes(block, at);
    case "resource":
      return resourceBytes(block, at);
    default:
      return utf8(JSON.stringify(block));
  }
};

const blockOf = (value: unknown, index: number): { block: ContentBlock; bytes: number } => {
  const at = `content[${index}]`;
  if (!isRecord(value)) throw invalid(`${at} must be an object.`);
  const type = value["type"];
  if (typeof type !== "string" || type === "")
    throw invalid(`${at}.type must be a non-empty string.`);
  optionalObject(value, at, "annotations");
  optionalObject(value, at, "_meta");
  const bytes = bytesOf(value, type, at);
  if (bytes > BLOCK_BYTES) {
    throw new Refusal(
      "message_too_large",
      `content[${index}] is ${bytes} bytes decoded; a block is at most ${BLOCK_BYTES}.`,
      { next_action: TOO_LARGE_NEXT, details: { index, type, bytes, limit: BLOCK_BYTES } },
    );
  }
  return { block: { ...value, type }, bytes };
};

/** The text a harness that reads only `message` is given: the text blocks and the links, apart. */
export const textOf = (content: readonly ContentBlock[]): string =>
  content
    .flatMap((block) => {
      if (block.type === "text" && typeof block["text"] === "string") return [block["text"]];
      if (block.type === "resource_link" && typeof block["uri"] === "string") return [block["uri"]];
      return [];
    })
    .join("\n\n");

/**
 * A content list as a call hands it over, read whole: every block's shape, each block's decoded
 * size and the message's, and the text it gives `message`, which keeps the message text limit.
 */
export const parseContent = (value: readonly unknown[]): ContentBlock[] => {
  if (value.length === 0) throw invalid("content must be a non-empty list of content blocks.");
  const read = value.map(blockOf);
  const bytes = read.reduce((sum, each) => sum + each.bytes, 0);
  if (bytes > MESSAGE_BYTES) {
    throw new Refusal(
      "message_too_large",
      `The content is ${bytes} bytes decoded; a message is at most ${MESSAGE_BYTES}.`,
      { next_action: TOO_LARGE_NEXT, details: { bytes, limit: MESSAGE_BYTES } },
    );
  }
  const content = read.map((each) => each.block);
  const message = textOf(content);
  if (message.trim() === "" && content.every((block) => block.type === "text")) {
    throw invalid("content must hold text or a block other than text.");
  }
  withinTextLimit(message);
  return content;
};

/**
 * The prompt a call asks for, from its text field or its content; a call may name one of them.
 * Attachments follow it as links, read as `attachmentLinks` reads them.
 */
export const promptOf = (
  field: "message" | "prompt",
  given: string | undefined,
  content: readonly ContentBlock[] | undefined,
  attachments?: readonly string[],
  here = true,
): Prompt | undefined => {
  if (given !== undefined && content !== undefined) {
    throw invalid(`Pass ${field} or content, not both.`);
  }
  const asked =
    content !== undefined
      ? { message: textOf(content), content }
      : given === undefined
        ? undefined
        : { message: checkMessage(given) };
  if (attachments === undefined) return asked;
  if (asked === undefined) throw invalid(`attachments go with ${field} or content.`);
  const head = asked.content ?? [{ type: "text", text: asked.message }];
  return withBlocks(parseContent([...head, ...attachmentLinks(attachments, here)]));
};

/** The prompt of a call that must name one: a send. */
export const requiredPrompt = (
  given: string | undefined,
  content: readonly ContentBlock[] | undefined,
  attachments?: readonly string[],
  here = true,
): Prompt => {
  const prompt = promptOf("message", given, content, attachments, here);
  if (prompt === undefined) throw invalid("Pass message or content.");
  return prompt;
};

/** The block types beyond text and links the blocks need their surface to take. */
export const contentNeeds = (content: readonly ContentBlock[] | undefined): string[] => [
  ...new Set(
    (content ?? [])
      .map((block) => block.type)
      .filter((type) => !CONTENT_BASELINE.some((base) => base === type)),
  ),
];

/** Refuses a prompt with a block the harness does not take, before anything is queued. */
export const requireContent = (
  driver: { readonly id: string; readonly capabilities: Capabilities },
  prompt: Prompt | undefined,
): void => {
  for (const type of contentNeeds(prompt?.content))
    requireCapability(driver, { kind: "content", type });
};

/** A prompt headed by one more text block, as its text is headed by that block's text. */
export const headed = (head: string, prompt: Prompt): Prompt =>
  prompt.content === undefined
    ? { message: `${head}\n\n${prompt.message}` }
    : withBlocks([{ type: "text", text: head }, ...prompt.content]);

export const followed = (prompt: Prompt, tail: string): Prompt =>
  prompt.content === undefined
    ? { message: `${prompt.message}\n\n${tail}` }
    : withBlocks([...prompt.content, { type: "text", text: tail }]);

const withBlocks = (content: readonly ContentBlock[]): Prompt => ({
  message: textOf(content),
  content,
});

/** Content read back from a request this host stored; anything else is not a content list. */
export const isStoredContent = (value: unknown): value is readonly ContentBlock[] =>
  Array.isArray(value) &&
  value.every((block: unknown) => isRecord(block) && typeof block["type"] === "string");
