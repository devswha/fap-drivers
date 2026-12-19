import { fileURLToPath } from "node:url";
import type { Prompt } from "../../core/content/content.ts";
import type { Frame } from "../../driver-kit/specs.ts";

// The `input` of `turn/start` and `turn/steer`. Text and links alone go as `message`, one text
// item, as before; with audio, images or attached media, every block goes in its order, text and
// other links as text, audio and images given as bytes inline as a `data:` URL (codex 0.177's
// `{ type: "audio", url }` and `{ type: "image", url }`), never as a URL codex would fetch itself.
// A link to a local file goes by its media type: an image as `localImage`, audio as `localAudio`,
// and a video as a mention of OpenAI's Video Understanding connector, whose tools codex uploads
// the original file to, with a text item naming the file.

/** An RFC 6838 audio type and nothing else: no parameters, so no `;` or `,` reaches the URL. */
const AUDIO_TYPE = /^audio\/[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,126}$/;

/** Raster types codex decodes; anything else, SVG included, is refused rather than guessed at. */
const IMAGE_TYPES: ReadonlySet<string> = new Set(["image/jpeg", "image/png", "image/webp"]);

const NATIVE: ReadonlySet<unknown> = new Set(["audio", "image", "localImage", "localAudio"]);

/** The app connector codex exposes Video Understanding as, and the tool a video turn needs. */
export const VIDEO_CONNECTOR = "connector_openai_video_tool";
export const VIDEO_TOOL = "video_understanding.video_view";

const VIDEO_MENTION: Frame = {
  type: "mention",
  name: "Video Understanding",
  path: `app://${VIDEO_CONNECTOR}`,
};

type Block = NonNullable<Prompt["content"]>[number];
type CodexInput = { readonly input: Frame[] } | { readonly problem: string };

const textItem = (text: string): Frame => ({ type: "text", text, text_elements: [] });

const videoText = (path: string): Frame =>
  textItem(
    `Attached video: ${path}\nInspect it with [$Video Understanding](app://${VIDEO_CONNECTOR}): ` +
      `call get_metadata with this exact path, then video_view with frames and audio when useful. ` +
      `Do not extract frames or audio with shell tools.`,
  );

/** The local path and media type of a link to a file, or undefined for any other block. */
const localFile = (block: Block): { readonly path: string; readonly mime: string } | undefined => {
  if (block.type !== "resource_link") return undefined;
  const uri = block["uri"];
  const mime = block["mime_type"];
  if (typeof uri !== "string" || typeof mime !== "string" || !uri.startsWith("file://"))
    return undefined;
  try {
    return { path: fileURLToPath(uri), mime };
  } catch {
    return undefined;
  }
};

const isVideo = (block: Block): boolean => localFile(block)?.mime.startsWith("video/") === true;

/** Whether a prompt attaches a local video, which needs the Video Understanding connector. */
export const attachesVideo = (prompt: Pick<Prompt, "content">): boolean =>
  (prompt.content ?? []).some(isVideo);

const linkItems = (block: Block, uri: unknown, where: string): Frame[] | string => {
  const file = localFile(block);
  if (file?.mime.startsWith("video/") === true) return [videoText(file.path)];
  if (file?.mime.startsWith("image/") === true) return [{ type: "localImage", path: file.path }];
  if (file?.mime.startsWith("audio/") === true) return [{ type: "localAudio", path: file.path }];
  return typeof uri === "string" ? [textItem(uri)] : `${where} has no uri`;
};

const itemsOf = (block: Block, at: number): Frame[] | string => {
  const where = `content[${at}]`;
  switch (block.type) {
    case "text":
      return typeof block["text"] === "string" ? [textItem(block["text"])] : `${where} has no text`;
    case "resource_link":
      return linkItems(block, block["uri"], where);
    case "audio": {
      const mime = block["mime_type"];
      const data = block["data"];
      if (typeof mime !== "string" || !AUDIO_TYPE.test(mime)) {
        return `${where}.mime_type ${JSON.stringify(mime)} is not an audio media type without parameters, such as audio/wav`;
      }
      if (typeof data !== "string") return `${where} has no data`;
      return [{ type: "audio", url: `data:${mime};base64,${data}` }];
    }
    case "image": {
      const mime = block["mime_type"];
      const data = block["data"];
      if (typeof mime !== "string" || !IMAGE_TYPES.has(mime)) {
        return `${where}.mime_type ${JSON.stringify(mime)} is not image/jpeg, image/png or image/webp`;
      }
      // Only the bytes go: a `uri` alone would have codex fetch the image itself.
      if (typeof data !== "string") return `${where} has no data`;
      return [{ type: "image", url: `data:${mime};base64,${data}` }];
    }
    default:
      return `${where} is a ${block.type} block, which codex does not take`;
  }
};

/** The input a prompt is sent as, or why codex cannot be sent it; no block is ever left out. */
export const codexInput = (prompt: Prompt): CodexInput => {
  const input: Frame[] = [];
  let mentioned = false;
  for (const [at, block] of (prompt.content ?? []).entries()) {
    const items = itemsOf(block, at);
    if (typeof items === "string") return { problem: items };
    // One mention per turn, ahead of the first video's text, however many videos it attaches.
    if (!mentioned && isVideo(block)) {
      input.push(VIDEO_MENTION);
      mentioned = true;
    }
    input.push(...items);
  }
  if (mentioned) return { input };
  return input.some((item) => NATIVE.has(item["type"]))
    ? { input }
    : { input: [textItem(prompt.message)] };
};
