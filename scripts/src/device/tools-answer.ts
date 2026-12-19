import { asText, isRecord, type Json } from "../core/disk/files.ts";
import { ERROR_CODES, Refusal, type ErrorCode } from "../core/primitives/result.ts";
import type { ToolAnswer } from "./tools-port.ts";

// What the caller's thread tools answered: the result they carry, or the refusal they gave, its
// own code kept as details.tool_code when this harness has none of that name.

const parseTextJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
};

// The eval cell exposes the structured tool result under `details.result`, and also serializes it
// into `text`. Reading `details.result` first and falling back to `text` parses both shapes once
// at the boundary.
export const extractPayload = (answer: ToolAnswer): Json | undefined => {
  if (isRecord(answer.details) && isRecord(answer.details["result"])) {
    return answer.details["result"];
  }
  if (typeof answer.text === "string") {
    const parsed = parseTextJson(answer.text);
    if (isRecord(parsed)) return parsed;
  }
  return undefined;
};

const errorCodeOf = (raw: string | undefined): ErrorCode =>
  ERROR_CODES.find((known) => known === raw) ?? "unsupported";

export const refusalFromTool = (op: string, payload: Json): Refusal => {
  const error = payload["error"];
  if (!isRecord(error)) {
    return new Refusal("harness_unavailable", `tools.${op} returned an invalid error payload.`, {
      details: { op },
    });
  }
  const rawCode = asText(error["code"]);
  const code = errorCodeOf(rawCode);
  const message = asText(error["message"]) ?? rawCode ?? `tools.${op} failed`;
  const next_action = asText(error["next_action"]);
  const rawDetails = isRecord(error["details"]) ? error["details"] : undefined;
  // omo's own code is kept on every refusal: it, not the code this harness maps it to, says
  // whether the call changed anything (omo-outcome.ts).
  const details = rawCode === undefined ? rawDetails : { ...rawDetails, tool_code: rawCode };
  return new Refusal(code, message, {
    ...(next_action === undefined ? {} : { next_action }),
    ...(details === undefined ? {} : { details }),
  });
};
