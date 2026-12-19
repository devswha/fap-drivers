import type { Infer } from "../../vendor/surface/index.ts";
import { decide } from "../driver/approvals.ts";
import type { Preset } from "../driver/capabilities.ts";
import type { inputs } from "../ops/fields.ts";
import type { Parsed } from "../ops/parse.ts";
import { readCeilings } from "./access.ts";
import { postControl } from "./controls.ts";
import type { Settings } from "./env.ts";
import type { ThreadId } from "./ids.ts";
import { targeted, withOperation } from "./operation.ts";
import { requestDigest } from "./request-digest.ts";
import { heldRequests, readRequests, type PendingRequest } from "./request-log.ts";
import { Refusal } from "./result.ts";
import { threadPath } from "./store.ts";
import { holderDir } from "./subagent-link.ts";
import { readTurns } from "./turns.ts";

/** request_answer's input as its parser hands it over (`ops/fields.ts`). */
export type AnswerParams = Parsed<Infer<typeof inputs.request_answer>>;

export type Answered = {
  readonly thread: ThreadId;
  readonly request_id: string;
  readonly outcome: "answered";
};

const optionKind = (
  request: Pick<PendingRequest, "options">,
  option_id: string,
): string | undefined => {
  const option = request.options?.find((each) => each["option_id"] === option_id);
  const kind = option?.["option_kind"];
  return typeof kind === "string" ? kind : undefined;
};

const REJECTS = ["reject_once", "reject_always"];

// A caller may allow only what a thread under its host's preset ceiling would be allowed, and the
// check fails closed: option kinds come from the agent, so only a known reject option passes
// unchecked; any other option needs the ceiling to allow the request's kind, and a request that
// names no kind is held to `permission`, which no preset short of full-access allows. The answer
// to a question passes, since it grants nothing: no preset answers one, a person does.
export const scopeRefusal = (
  preset_ceiling: Preset,
  request: Pick<PendingRequest, "approval_kind" | "options">,
  option_id: string | undefined,
): Refusal | undefined => {
  if (option_id === undefined || request.approval_kind === "question") return undefined;
  if (REJECTS.includes(optionKind(request, option_id) ?? "")) return undefined;
  const kind = request.approval_kind ?? "permission";
  if (decide(preset_ceiling, kind) === "allow") return undefined;
  return new Refusal(
    "scope_denied",
    `This host runs threads up to ${preset_ceiling}, which does not allow a ${kind} request.`,
    {
      next_action: "Answer with a decline option, or ask the host's owner to raise the ceiling.",
      details: { reason: "preset_ceiling", ceiling: preset_ceiling, approval_kind: kind },
    },
  );
};

/** Answers a pending request of a thread's running turn, once; the runner decides first. */
export const answerRequest = (settings: Settings, params: AnswerParams): Promise<Answered> =>
  withOperation(
    settings,
    {
      thread: {
        address: params.thread,
        ...(params.all_scope === undefined ? {} : { all_scope: params.all_scope }),
      },
    },
    async (located) => {
      const { record } = targeted(located);
      const dir = threadPath(settings.stateDir, record.thread);
      const { request_id } = params;
      const log = await readRequests(dir);
      const outcome = log.resolved.get(request_id);
      if (outcome !== undefined)
        throw new Refusal("already_answered", `The request was already resolved: ${outcome}.`, {
          details: { request_id, outcome },
        });
      const request = log.pending.find((each) => each.request_id === request_id);
      if (request === undefined)
        throw new Refusal("not_found", `Thread ${record.thread} has no request ${request_id}.`, {
          details: { request_id },
        });
      if (params.digest !== undefined) {
        const expected = request.digest ?? requestDigest(request);
        if (params.digest !== expected)
          throw new Refusal(
            "invalid_arguments",
            "Request digest does not match the pending request.",
            {
              next_action:
                "Re-read the pending request and confirm what it shows before answering.",
              details: { reason: "request_digest_mismatch", request_id },
            },
          );
      }
      const refused = scopeRefusal(
        (await readCeilings(settings)).preset_ceiling,
        request,
        params.option_id,
      );
      if (refused !== undefined) throw refused;
      const held = await heldRequests(dir, log, await readTurns(dir));
      if (!held.some((each) => each.request_id === request_id))
        throw new Refusal("approval_unavailable", "No runner holds the turn that asked.", {
          next_action: "Send the answer as a message in a new turn instead.",
          details: { request_id, turn_id: request.turn_id },
        });
      // A subagent's request is held by its parent's runner, which reads the parent turn's controls.
      const holder = holderDir(settings.stateDir, record);
      const turn =
        record.subagent === undefined
          ? request.turn_id
          : (await readTurns(holder)).states.find((state) => state.status === "running")?.request
              .turn_id;
      if (turn === undefined)
        throw new Refusal("approval_unavailable", "No runner holds the turn that asked.", {
          next_action: "Send the answer to the parent thread in a new turn instead.",
          details: { request_id, turn_id: request.turn_id },
        });
      const settled = await postControl(holder, turn, {
        kind: "answer",
        request_id,
        ...(params.option_id === undefined ? {} : { option_id: params.option_id }),
        ...(params.answer === undefined ? {} : { answer: params.answer }),
        ...(params.comment === undefined ? {} : { comment: params.comment }),
        ...(params.digest === undefined ? {} : { digest: params.digest }),
        by: { actor: "user" },
      });
      if (!settled.ok)
        throw new Refusal(settled.code, settled.message, {
          details: {
            request_id,
            ...(settled.reason === undefined ? {} : { reason: settled.reason }),
          },
        });
      return { thread: record.thread, request_id, outcome: "answered" };
    },
  );
