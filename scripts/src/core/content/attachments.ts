import { statSync } from "node:fs";
import { basename, extname, isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";
import { Refusal } from "../primitives/result.ts";
import type { ResourceLinkBlock } from "./content.ts";

// A call's attachments: files on the thread's machine, each sent as a link to its file:// URL with
// the media type its extension names, so every harness takes them where it takes links.

const MAX_ATTACHMENTS = 20;

const ATTACHMENT_TYPES: ReadonlyMap<string, string> = new Map([
  [".mp4", "video/mp4"],
  [".m4v", "video/mp4"],
  [".webm", "video/webm"],
  [".mov", "video/quicktime"],
  [".png", "image/png"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".webp", "image/webp"],
  [".gif", "image/gif"],
  [".wav", "audio/wav"],
  [".mp3", "audio/mpeg"],
  [".m4a", "audio/mp4"],
  [".aac", "audio/aac"],
  [".flac", "audio/flac"],
  [".ogg", "audio/ogg"],
]);

/** The media type an attached file is linked with, by its extension. */
export const attachmentType = (path: string): string =>
  ATTACHMENT_TYPES.get(extname(path).toLowerCase()) ?? "application/octet-stream";

const invalid = (message: string): Refusal =>
  new Refusal("invalid_arguments", message, {
    next_action: "Pass the absolute path of a regular file on the thread's machine.",
  });

/**
 * A call's attachments as resource_link blocks to file:// URLs. Each path is checked to be a
 * regular file only `here`, on the machine that runs the thread: a call that travels to another
 * machine is read there again, against that machine's files.
 */
export const attachmentLinks = (paths: readonly string[], here: boolean): ResourceLinkBlock[] => {
  if (paths.length === 0 || paths.length > MAX_ATTACHMENTS) {
    throw invalid(`attachments must name 1 to ${MAX_ATTACHMENTS} files.`);
  }
  return paths.map((path, at) => {
    if (!isAbsolute(path)) throw invalid(`attachments[${at}] must be an absolute path.`);
    if (here && statSync(path, { throwIfNoEntry: false })?.isFile() !== true) {
      throw invalid(`attachments[${at}] (${path}) is not a regular file on this machine.`);
    }
    return {
      type: "resource_link",
      uri: pathToFileURL(path).href,
      name: basename(path),
      mime_type: attachmentType(path),
    };
  });
};
