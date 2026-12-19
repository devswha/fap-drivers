import { s } from "../../vendor/surface/index.ts";
import type { ContentBlock } from "../core/content/content.ts";

// The fields of a message a turn is sent as; ops/fields.ts builds thread_send's input from them.

export const message = s.string({ description: "The prompt of a turn; or pass content." });
export const content = s.json<readonly ContentBlock[]>({
  type: "array",
  items: { type: "object" },
  description:
    "Content blocks instead of text: text, image, audio, resource_link, resource. A block is at most 5 MiB decoded, the message 20 MiB.",
});
export const attachments = s.array(s.string(), {
  description:
    "1 to 20 absolute paths of files on the thread's machine, sent after the text as resource_link blocks.",
});
export const delivery = s.enum(["auto", "steer", "follow_up"], { description: "Default: auto." });
export const expected_turn_id = s.string({ description: "The running turn the message is for." });
export const summary = s.string({ description: "A short label the turn is shown with." });
