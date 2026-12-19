import { declinedNotice, META_MAX, shownRequest, type Shown } from "./shown.ts";
import { acp, isRecord, type AcpConnection, type AcpVersion, type Json } from "../../../sdk.ts";
import type { FaceClient } from "./calls.ts";
import {
  cardIds,
  declineOf,
  elicitation,
  permission,
  Unaskable,
  type Request,
} from "./ask-shape.ts";

export { cardIds, declineOf, type Request };

export type Asking = {
  readonly connection: AcpConnection;
  readonly client: FaceClient;
  readonly version: AcpVersion;
  /** The client capabilities the editor declared at `initialize`. */
  readonly editor: Json;
  readonly warn: (message: string) => void;
  /** Runnable fields arrive already escaped from `core/events/transcript.ts`. */
  readonly preEscaped?: boolean;
};

const answerOf = (elicit: boolean, reply: Json | undefined): Json | undefined => {
  if (reply === undefined) return undefined;
  if (elicit) {
    const action = reply["action"];
    if (action !== "accept" && action !== "decline" && action !== "cancel") return undefined;
    return {
      answer: { action, ...(reply["content"] === undefined ? {} : { content: reply["content"] }) },
    };
  }
  const outcome = isRecord(reply["outcome"]) ? reply["outcome"] : {};
  return outcome["outcome"] === "selected" && typeof outcome["optionId"] === "string"
    ? { option_id: outcome["optionId"] }
    : undefined;
};

const declared = (editor: Json, mode: string): boolean => {
  const elicit = editor["elicitation"];
  return isRecord(elicit) && isRecord(elicit[mode]);
};

const askEditor = async (
  asking: Asking,
  session: string,
  request: Request,
  signal: AbortSignal,
): Promise<{ readonly answer?: Json; readonly refusal?: string }> => {
  if (request.unshowable !== undefined) {
    asking.warn(
      `request ${request.request_id} not put to the editor: ${request.unshowable.reason}`,
    );
    asking.connection.notify("session/update", {
      sessionId: session,
      update: declinedNotice(request.title, request.unshowable.reason),
    });
    return { refusal: request.unshowable.reason };
  }
  const elicit = request.request_kind === "elicitation";
  if (elicit && !declared(asking.editor, request.url === undefined ? "form" : "url")) return {};
  const method = elicit ? "elicitation/create" : "session/request_permission";
  // Whatever goes wrong while the request is made fit to show, it is not put to the editor.
  const shown = ((): Shown => {
    try {
      return shownRequest(
        elicit
          ? elicitation(session, request)
          : permission(session, asking.version, request, asking.preEscaped),
        asking.preEscaped === true ? { preEscaped: true } : {},
      );
    } catch (error) {
      return error instanceof Unaskable
        ? { refused: error.message, reason: error.reason }
        : { refused: "request", reason: "request has no valid shape" };
    }
  })();
  if ("refused" in shown) {
    asking.warn(`request ${request.request_id} not put to the editor: ${shown.reason}`);
    asking.connection.notify("session/update", {
      sessionId: session,
      update: declinedNotice(request.title, shown.reason),
    });
    return { refusal: shown.reason };
  }
  for (const path of shown.dropped)
    asking.warn(
      `request ${request.request_id}: ${path} is over ${META_MAX} characters and was left out`,
    );
  const reply = await asking.connection
    .request(method, shown.params, signal)
    .catch((error: unknown) => {
      if (!signal.aborted) asking.warn(`the editor did not answer ${method}: ${String(error)}`);
      return undefined;
    });
  const answer = answerOf(elicit, reply);
  return answer === undefined ? {} : { answer };
};

/**
 * Puts one request to the editor and answers the thread with its reply, unless `signal` withdraws
 * it first (another caller answered). An answer the host refuses is followed by the decline, and a
 * request that cannot be declined ends its turn.
 */
export const ask = async (
  asking: Asking,
  session: string,
  request: Request,
  signal: AbortSignal,
): Promise<"answered" | "other"> => {
  const { answer: given, refusal } = await askEditor(asking, session, request, signal);
  if (signal.aborted) return "other";
  const decline = declineOf(request);
  const digest =
    request.digest === undefined ? undefined : (acp.tryRequestDigest(request) ?? request.digest);
  for (const answer of [given, decline]) {
    if (answer === undefined || signal.aborted) continue;
    const payload =
      answer === decline && refusal !== undefined ? { ...answer, comment: refusal } : answer;
    const answered = await asking.client.call("request_answer", {
      thread: session,
      request_id: request.request_id,
      ...(digest === undefined ? {} : { digest }),
      ...payload,
    });
    if (answered.kind === "ok") return "answered";
    if (answered.error.code === "already_answered") return "other";
    asking.warn(`request ${request.request_id}: ${answered.error.message}`);
  }
  if (signal.aborted) return "other";
  const interrupted = await asking.client.call("thread_interrupt", {
    thread: session,
    turn_id: request.turn_id,
  });
  if (interrupted.kind === "error")
    asking.warn(`request ${request.request_id} left unanswered: ${interrupted.error.message}`);
  return "other";
};
