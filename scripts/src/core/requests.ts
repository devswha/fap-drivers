import type { ApprovalKind } from "../driver/approvals.ts";
import type { Preset } from "../driver/capabilities.ts";
import type { HarnessEvent, RequestsSetting } from "../driver/contract.ts";
import type { Clock } from "../driver/rpc-answers.ts";
import type { AnswerControl, Control, Settlement } from "./controls.ts";
import { isRecord, type Json } from "./files.ts";
import { maskJson } from "./redact.ts";
import { requestDigest } from "./request-digest.ts";
import { boundRequest, sanitizeRequest } from "./shown.ts";
import type { VocabularyBody } from "./vocabulary.ts";

// A request is what a harness asks its client and waits on: a permission, a question, an
// elicitation. It is raised as a `request` event and resolved exactly once, by the first valid
// answer a caller posts (controls.ts), by its fallback (the thread's preset) at once or when its
// answer window closes, or by the end of the turn; a `request_resolved` event says which.

/** What the thread's preset would answer, and the preset that says so. */
export type Fallback = { readonly preset: Preset; readonly answer: Json };

export type RequestAsk = {
  readonly request_kind: string;
  readonly approval_kind?: ApprovalKind;
  readonly title: string;
  readonly description?: string;
  readonly subject?: Json;
  /** Each `{ option_id, name, option_kind }`; an answer to a request with options names one. */
  readonly options?: readonly Json[];
  readonly schema?: Json;
  readonly url?: string;
  readonly fallback?: Fallback;
  /** How long a caller may answer before the fallback does; 0 answers at once. */
  readonly answer_ms: number;
  readonly _meta?: Json;
  /** Why a caller's answer is no answer to this request, as the harness reads answers. */
  readonly check?: (answer: unknown) => string | undefined;
  /** Settles when the harness itself ends the request: it withdrew it, or finished it another way. */
  readonly withdrawn?: Promise<Resolved>;
  /** The harness's own id of the subagent that asks: the request is the child's, not the turn's. */
  readonly subagent?: string;
};

export type Outcome = "answered" | "declined" | "cancelled" | "timed_out" | "auto";

export type Resolved = { readonly outcome: Outcome; readonly answer?: unknown; readonly by?: Json };

export type Requests = {
  readonly raise: (ask: RequestAsk) => Promise<Resolved>;
  /** The turn's controls that are no answer, for the harness's own reader. */
  readonly others: AsyncIterable<Control>;
  readonly pending: () => number;
};

/**
 * The window and fallback a thread's `requests` setting gives a request: the preset answers at
 * once, `{ answer_ms }` waits that long for a caller first, and `wait` has no fallback at all.
 */
export const requestPolicy = (
  setting: RequestsSetting | undefined,
  fallback: Fallback | undefined,
): Pick<RequestAsk, "answer_ms" | "fallback"> => {
  if (setting === "wait" || fallback === undefined) return { answer_ms: Number.POSITIVE_INFINITY };
  return {
    answer_ms: setting === undefined || setting === "preset" ? 0 : setting.answer_ms,
    fallback,
  };
};

type Open = {
  readonly ask: RequestAsk;
  readonly digest: string;
  readonly resolve: (resolved: Resolved) => void;
  readonly window: AbortController;
  /** An answer is being settled with its caller; the window and the turn's end wait for it. */
  claimed: boolean;
  due: boolean;
};

const optionIds = (ask: RequestAsk): string[] | undefined =>
  ask.options?.flatMap((option) =>
    typeof option["option_id"] === "string" ? [option["option_id"]] : [],
  );

const isCancelled = (answer: unknown): boolean =>
  isRecord(answer) && answer["outcome"] === "cancelled" && Object.keys(answer).length === 1;

// The answer a valid control gives, or why it is no answer to this request.
const answerOf = (ask: RequestAsk, control: AnswerControl): Json | string => {
  const ids = optionIds(ask);
  const comment = control.comment === undefined ? {} : { comment: control.comment };
  if (ids !== undefined && ids.length > 0) {
    // A client that cancels the request names no option (ACP's `cancelled` outcome).
    if (control.option_id === undefined && isCancelled(control.answer))
      return { answer: control.answer, ...comment };
    if (control.option_id === undefined || !ids.includes(control.option_id))
      return `option_id must be one of ${ids.join(", ")}.`;
    return { option_id: control.option_id, ...comment };
  }
  if (control.answer === undefined) return "This request takes an answer, not an option.";
  return ask.check?.(control.answer) ?? { answer: control.answer, ...comment };
};

const refused = (code: "invalid_arguments" | "not_found" | "already_answered", message: string) =>
  ({ ok: false, code, message }) satisfies Settlement;

export type RequestsOptions = {
  readonly emit: (event: HarnessEvent) => void;
  readonly controls: AsyncIterable<Control>;
  readonly clock: Clock;
  /** Aborted when the turn ends: every request still open is cancelled. */
  readonly ended: AbortSignal;
  /** The turn's interrupt as it is now: an interrupt cancels the requests open when it comes. */
  readonly interrupted?: () => AbortSignal;
  /** Handed values and secrets to mask before bounds and digest run at write time. */
  readonly hide?: readonly string[] | (() => readonly string[]);
};

export const openRequests = (options: RequestsOptions): Requests => {
  const { emit, clock, ended } = options;
  const open = new Map<string, Open>();
  const done = new Set<string>();
  const tell = (event: VocabularyBody, subagent: string | undefined): void => {
    emit({ type: "vocabulary", event, ...(subagent === undefined ? {} : { subagent }) });
  };
  const finish = (request_id: string, resolved: Resolved): void => {
    const request = open.get(request_id);
    if (request === undefined) return;
    open.delete(request_id);
    done.add(request_id);
    request.window.abort();
    tell({ kind: "request_resolved", request_id, ...resolved }, request.ask.subagent);
    request.resolve(resolved);
  };
  const byPreset = (fallback: Fallback): Json => ({ actor: "preset", preset: fallback.preset });
  ended.addEventListener(
    "abort",
    () => {
      for (const [id, request] of open) if (!request.claimed) finish(id, { outcome: "cancelled" });
    },
    { once: true },
  );

  const raise = (ask: RequestAsk): Promise<Resolved> => {
    const request_id = Bun.randomUUIDv7();
    const { answer_ms, fallback, check: _check, withdrawn, subagent, ...shown } = ask;
    const hide = typeof options.hide === "function" ? options.hide() : (options.hide ?? []);
    const masked: unknown = hide.length === 0 ? shown : maskJson(hide, shown);
    const bounded = boundRequest(masked);
    const digest = requestDigest(sanitizeRequest(bounded));
    const windowed = fallback !== undefined && answer_ms > 0 && Number.isFinite(answer_ms);
    tell(
      {
        kind: "request",
        request_id,
        ...bounded,
        digest,
        blocking: true,
        ...(windowed ? { deadline: new Date(Date.now() + answer_ms).toISOString() } : {}),
        ...(fallback === undefined ? {} : { fallback: { actor: "preset", ...fallback } }),
      },
      subagent,
    );
    const { promise, resolve } = Promise.withResolvers<Resolved>();
    const window = new AbortController();
    open.set(request_id, { ask, digest, resolve, window, claimed: false, due: false });
    void withdrawn?.then((resolved) => {
      if (open.get(request_id)?.claimed === false) finish(request_id, resolved);
    });
    const interrupt = options.interrupted?.();
    interrupt?.addEventListener(
      "abort",
      () => {
        if (open.get(request_id)?.claimed === false) finish(request_id, { outcome: "cancelled" });
      },
      { once: true, signal: window.signal },
    );
    if (ended.aborted || interrupt?.aborted === true) finish(request_id, { outcome: "cancelled" });
    else if (fallback !== undefined && !windowed)
      finish(request_id, { outcome: "auto", answer: fallback.answer, by: byPreset(fallback) });
    else if (windowed) {
      void clock.sleep(answer_ms, window.signal).then(() => {
        const request = open.get(request_id);
        if (window.signal.aborted || request === undefined) return;
        if (request.claimed) request.due = true;
        else
          finish(request_id, {
            outcome: "timed_out",
            answer: fallback.answer,
            by: byPreset(fallback),
          });
      });
    }
    return promise;
  };

  // An answer is settled with its caller before it resolves the request, so a caller told
  // `answered` is the one the harness reads; one whose caller gave up first leaves it open.
  const answer = async (control: Extract<Control, AnswerControl>): Promise<void> => {
    const request = open.get(control.request_id);
    if (request === undefined || request.claimed) {
      await control.settle(
        done.has(control.request_id) || request?.claimed === true
          ? refused("already_answered", "The request was already resolved.")
          : refused("not_found", "This turn raised no such request."),
      );
      return;
    }
    if (control.digest !== undefined && control.digest !== request.digest) {
      await control.settle({
        ok: false,
        code: "invalid_arguments",
        reason: "request_digest_mismatch",
        message: "Request digest does not match the pending request.",
      });
      return;
    }
    const given = answerOf(request.ask, control);
    if (typeof given === "string") {
      await control.settle(refused("invalid_arguments", given));
      return;
    }
    request.claimed = true;
    const won = await control.settle({ ok: true, result: { outcome: "answered" } });
    request.claimed = false;
    const fallback = request.ask.fallback;
    if (won) finish(control.request_id, { outcome: "answered", answer: given, by: control.by });
    else if (ended.aborted) finish(control.request_id, { outcome: "cancelled" });
    else if (request.due && fallback !== undefined)
      finish(control.request_id, {
        outcome: "timed_out",
        answer: fallback.answer,
        by: byPreset(fallback),
      });
  };

  const rest: Control[] = [];
  let wake: (() => void) | undefined;
  let drained = false;
  const pump = async (): Promise<void> => {
    for await (const control of options.controls) {
      if (control.kind === "answer") await answer(control);
      else {
        rest.push(control);
        wake?.();
      }
    }
    drained = true;
    wake?.();
  };
  void pump();
  async function* others(): AsyncGenerator<Control> {
    for (;;) {
      const next = rest.shift();
      if (next !== undefined) yield next;
      else if (drained) return;
      else
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
    }
  }
  return { raise, others: others(), pending: () => open.size };
};
