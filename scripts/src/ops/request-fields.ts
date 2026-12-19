import { s } from "../../vendor/surface/index.ts";
import type { RequestsSetting } from "../driver-kit/contract.ts";

// The fields of a thread's requests (core/requests/requests.ts): who answers them, set at create, and
// what request_answer takes beside the thread's address.

// Checked by thread_create itself (request-setting.ts), which names what it takes.
export const requests = s.json<RequestsSetting>({
  anyOf: [
    s.enum(["preset", "wait"]).json,
    { type: "object", properties: { answer_ms: s.integer({ minimum: 1 }).json } },
  ],
  description: "Who answers the harness's requests. Default: preset, at once.",
});

export const request_id = s.string({ description: "A pending request, as thread_read lists it." });
export const option_id = s.string({
  description: "The option chosen, for a request with options.",
});
export const answer = s.json<unknown>({ description: "The answer to a request without options." });
export const comment = s.string({ description: "Said to the harness beside the answer." });
export const digest = s.string({
  description: "SHA-256 digest of the pending request shown to the approver.",
});

export const answerFields = {
  request_id,
  option_id: s.optional(option_id),
  answer: s.optional(answer),
  comment: s.optional(comment),
  digest: s.optional(digest),
};
