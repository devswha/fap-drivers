import type { TurnOutcome } from "../../driver-kit/contract.ts";
import type { Frame } from "../../driver-kit/specs.ts";
import { asText, isRecord } from "../../core/disk/files.ts";
import { assertNever } from "../../core/primitives/result.ts";
import { ended, itemStep, toolName, turnState, type CodexTurn } from "./frames.ts";

// A folded turn as the thread tools report it, and a turn the server listed folded the same way.

type Parsed = { readonly value: unknown } | { readonly error: string };

export const parseAnswer = (text: string): Parsed => {
  try {
    const value: unknown = JSON.parse(text);
    return { value };
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return { error: `the final answer is not the JSON the schema asks for: ${error.message}` };
  }
};

// The answer is the last final message; a turn that wrote only commentary answers its last one.
const responseOf = (state: CodexTurn): string =>
  (state.messages.findLast((message) => message.final) ?? state.messages.at(-1))?.text ?? "";

export const outcome = (state: CodexTurn, structured: boolean): TurnOutcome => {
  const response = responseOf(state);
  const base = {
    response,
    ...(state.usage === undefined ? {} : { usage: state.usage }),
    ...(state.end === undefined ? {} : { harness_status: state.end }),
  };
  const end = state.end;
  switch (end) {
    case "interrupted":
      return { ...base, status: "interrupted" };
    case "failed":
    case undefined:
      return { ...base, status: "error", error: state.failure ?? "the turn never completed" };
    case "completed": {
      if (!structured) return { ...base, status: "success" };
      const parsed = parseAnswer(response);
      return "value" in parsed
        ? { ...base, status: "success", structured_output: parsed.value }
        : { ...base, status: "error", error: parsed.error };
    }
    default:
      return assertNever(end);
  }
};

/** A turn `thread/turns/list` returned, folded as if its items had just completed. */
export const listedTurn = (request: string, thread_id: string, turn: Frame): CodexTurn => {
  const items = Array.isArray(turn["items"]) ? turn["items"].filter(isRecord) : [];
  const id = asText(turn["id"]);
  const running = turn["status"] === "inProgress";
  // In a turn still running, a tool still running is folded as started, so its own completion is
  // counted when it comes; a message with text is kept, and replaced by a later copy of itself.
  const settled = (item: Frame): boolean =>
    !running ||
    (toolName(item) === undefined
      ? (asText(item["text"]) ?? "") !== ""
      : item["status"] !== "inProgress");
  const folded = items.reduce<CodexTurn>(
    (state, item) => itemStep(state, item, settled(item))[0],
    turnState(request, thread_id, id),
  );
  return running ? folded : ended(folded, turn);
};
