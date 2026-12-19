import { isRecord } from "../../core/disk/files.ts";
import type { Ask, Frame } from "../../driver-kit/specs.ts";
import { VIDEO_CONNECTOR, VIDEO_TOOL } from "./input.ts";
import { isReplyTo, replyError, resultOf } from "./wire.ts";

// Whether a codex thread can watch a video: its codex_apps server lists OpenAI's Video
// Understanding connector with the tool that reads frames and audio. The connector comes with the
// signed-in account and workspace, so the server is asked, not assumed. An error, a server too old
// to know the method, or no answer in time all read as unavailable, so a turn never waits on it.

const ANSWER_MS = 20_000;

const listsTool = (server: unknown): boolean => {
  if (!isRecord(server)) return false;
  const tools = server["tools"];
  if (Array.isArray(tools))
    return tools.some((tool) => isRecord(tool) && tool["name"] === VIDEO_TOOL);
  return isRecord(tools) && Object.hasOwn(tools, VIDEO_TOOL);
};

const listed = (reply: Frame): boolean => {
  if (replyError(reply) !== undefined) return false;
  const data = resultOf(reply)["data"];
  return Array.isArray(data) && data.some(listsTool);
};

export const videoToolListed = async (
  ask: Ask,
  thread_id: string,
  within = ANSWER_MS,
): Promise<boolean> => {
  const params = {
    threadId: thread_id,
    serverName: "codex_apps",
    connectorId: VIDEO_CONNECTOR,
    detail: "toolsAndAuthOnly",
  };
  const asked = ask((id) => ({
    send: { id, method: "mcpServerStatus/list", params },
    match: (frame) => isReplyTo(frame, id),
  })).then(listed, () => false);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), within);
  });
  try {
    return await Promise.race([asked, late]);
  } finally {
    clearTimeout(timer);
  }
};
