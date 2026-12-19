import { asText, isRecord, type Json } from "../../core/disk/files.ts";
import { requestPolicy, type Resolved } from "../../core/requests/requests.ts";
import type { PeerIo } from "../../driver-kit/specs.ts";
import { requestMetaFits, requestText } from "./request-text.ts";

// elicitation/create as a request (core/requests/requests.ts) of kind `elicitation`: a form carries the
// agent's schema, a URL its link and id. Only a person can answer a question, so the fallback
// declines under every preset. A caller answers with `{ action, content? }`; the agent's
// elicitation/complete finishes a URL request itself (the peer hands that in as `withdrawn`).
// The answer is recorded in `request_resolved`: ACP and MCP forbid asking for secrets in form
// mode, and a URL request's answer is only an action.

export const ELICIT = "elicitation/create";
/** The agent's notification that a URL elicitation is done. */
export const ELICIT_DONE = "elicitation/complete";

const ACTIONS = new Set(["accept", "decline", "cancel"]);

export const elicitationAnswerProblem = (answer: unknown): string | undefined =>
  isRecord(answer) &&
  ACTIONS.has(asText(answer["action"]) ?? "") &&
  (answer["content"] === undefined || isRecord(answer["content"]))
    ? undefined
    : "answer must be { action: accept | decline | cancel, content? }.";

/** What an agent's elicitation/complete settles its URL request with. */
export const completedByAgent: Resolved = {
  outcome: "answered",
  answer: { answer: { action: "accept" } },
  by: { actor: "agent" },
};

export const askElicitation = async (
  io: Pick<PeerIo, "thread" | "raise">,
  params: Json,
  withdrawn: Promise<Resolved>,
): Promise<Json> => {
  const url = asText(params["url"]);
  const schema = isRecord(params["requestedSchema"]) ? params["requestedSchema"] : undefined;
  const ids: [string, unknown][] = [
    ["elicitation_id", params["elicitationId"]],
    ["tool_call_id", params["toolCallId"]],
    ["request_id", params["requestId"]],
  ];
  const resolved = await io.raise({
    request_kind: "elicitation",
    title: requestText(params["message"]) ?? "a question",
    ...(isRecord(params["_meta"]) && requestMetaFits(params["_meta"])
      ? { _meta: params["_meta"] }
      : {}),
    ...(url === undefined ? {} : { url }),
    ...(schema === undefined ? {} : { schema }),
    subject: Object.fromEntries(ids.filter(([, value]) => value !== undefined)),
    check: elicitationAnswerProblem,
    ...requestPolicy(io.thread.requests, {
      preset: io.thread.preset,
      answer: { answer: { action: "decline" } },
    }),
    withdrawn,
  });
  const given = isRecord(resolved.answer) ? resolved.answer["answer"] : undefined;
  return isRecord(given) && elicitationAnswerProblem(given) === undefined
    ? given
    : { action: "cancel" };
};
