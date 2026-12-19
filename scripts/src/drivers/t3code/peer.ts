import { asText, isRecord, type Json } from "../../core/disk/files.ts";
import { requestPolicy } from "../../core/requests/requests.ts";
import type { Frame, Peer, PeerIo } from "../../driver-kit/specs.ts";

// A question a T3 run asks (t3_pending_request) reaches the caller as a request event of the
// running turn, through the kit's peer: a caller answers it with request_answer, else the thread's
// preset does, which declines a question whatever the preset. A declined question is answered to
// T3 with no answers, as the codex app server driver answers one; T3 keeps the run going.

type Asked = { readonly id: string; readonly question: string; readonly options: readonly Json[] };

const askedOf = (value: unknown): Asked[] =>
  (Array.isArray(value) ? value : []).flatMap((each: unknown) => {
    if (!isRecord(each)) return [];
    const id = asText(each["id"]);
    const question = asText(each["question"]);
    if (id === undefined || question === undefined) return [];
    const options = (Array.isArray(each["options"]) ? each["options"] : []).flatMap(
      (option: unknown) => {
        if (!isRecord(option)) return [];
        const name = asText(option["label"]);
        if (name === undefined) return [];
        return [{ option_id: asText(option["value"]) ?? name, name, option_kind: "allow_once" }];
      },
    );
    return [{ id, question, options }];
  });

/** T3's `answers`, keyed by question id, from what the caller chose or wrote. */
export const answersOf = (asked: readonly Asked[], answer: unknown): Json => {
  if (typeof answer === "string") return asked[0] === undefined ? {} : { [asked[0].id]: answer };
  if (!isRecord(answer)) return {};
  const chosen = asText(answer["option_id"]);
  if (chosen !== undefined) return asked[0] === undefined ? {} : { [asked[0].id]: chosen };
  const known = new Set(asked.map((each) => each.id));
  return Object.fromEntries(Object.entries(answer).filter(([key]) => known.has(key)));
};

export const questionPeer = (io: PeerIo): Peer => ({
  serve: (frame: Frame) => {
    if (frame["method"] !== "t3/question") return undefined;
    const id = frame["id"];
    const params = isRecord(frame["params"]) ? frame["params"] : {};
    const asked = askedOf(params["questions"]);
    const first = asked[0];
    const raised = io.raise({
      request_kind: "question",
      approval_kind: "question",
      title: first?.question ?? "T3 Code asks a question",
      ...(asked.length > 1 ? { description: asked.map((each) => each.question).join("\n") } : {}),
      ...(first === undefined || first.options.length === 0 ? {} : { options: first.options }),
      schema: {
        type: "object",
        properties: Object.fromEntries(asked.map((each) => [each.id, { type: "string" }])),
      },
      ...requestPolicy(io.thread.requests, {
        preset: io.thread.preset,
        answer: { declined: true },
      }),
    });
    return raised.then((resolved) => ({
      id,
      result: { answers: resolved.outcome === "answered" ? answersOf(asked, resolved.answer) : {} },
    }));
  },
  close: () => Promise.resolve(),
});
