import { asNumber, asText, isRecord, type Json } from "../../core/disk/files.ts";
import type { TurnInput, TurnOutcome, Usage } from "../../driver-kit/contract.ts";
import { blockToAcp } from "./names.ts";

// `session/prompt` out and its reply in. A message goes as its content blocks, in ACP's names, or
// as one text block; a block the agent did not advertise was refused when it was sent. On v1
// the reply ends the turn: `end_turn` succeeds, `cancelled` is an interrupt, and any other stop
// reason ends it `error` with the reason kept in `harness_status`.

/**
 * The prompt's blocks in ACP's names: its content, or its message as one text block. An extension
 * block (a type that begins with `_`) is the caller's own and goes as written.
 */
export const promptBlocks = (said: {
  readonly content?: TurnInput["content"];
  readonly message?: string;
  readonly text?: string;
}): readonly Json[] =>
  (said.content ?? [{ type: "text", text: said.message ?? said.text ?? "" }]).map(blockToAcp);

const GRANTS: Readonly<Record<string, string>> = {
  image: "content.image",
  audio: "content.audio",
  resource: "content.resource",
};

/**
 * A block type of the turn that this agent's own initialize does not grant. Sends are checked
 * against the thread's capabilities, which the probe read; an agent may have dropped one since.
 */
export const ungranted = (
  content: TurnInput["content"],
  granted: Readonly<Record<string, boolean>>,
): string | undefined =>
  content
    ?.map((block) => block.type)
    .find((type) => {
      const grant = GRANTS[type];
      return grant !== undefined && granted[grant] !== true;
    });

/** The token usage a prompt reply carries, which the stable schema leaves out and agents send. */
export const usageOf = (value: unknown): Usage | undefined => {
  if (!isRecord(value)) return undefined;
  const total = asNumber(value["totalTokens"]);
  const input = asNumber(value["inputTokens"]);
  const output = asNumber(value["outputTokens"]);
  if (total === undefined && input === undefined && output === undefined) return undefined;
  const write = asNumber(value["cachedWriteTokens"]);
  return {
    input_tokens: input ?? 0,
    output_tokens: output ?? 0,
    thinking_tokens: asNumber(value["thoughtTokens"]) ?? 0,
    cache_read_tokens: asNumber(value["cachedReadTokens"]) ?? 0,
    ...(write === undefined ? {} : { cache_write_tokens: write }),
    total_tokens: total ?? (input ?? 0) + (output ?? 0),
  };
};

const STATUS: Readonly<Record<string, TurnOutcome["status"]>> = {
  end_turn: "success",
  cancelled: "interrupted",
};

export const outcomeOf = (
  result: Json | undefined,
  failure: string | undefined,
  response: string,
): TurnOutcome => {
  const stop = asText(result?.["stopReason"]);
  const usage = usageOf(result?.["usage"]);
  const status = failure === undefined && stop !== undefined ? (STATUS[stop] ?? "error") : "error";
  const error =
    failure ?? (status === "error" ? `the agent stopped: ${stop ?? "no stop reason"}` : undefined);
  return {
    status,
    response,
    ...(stop === undefined ? {} : { harness_status: stop }),
    ...(error === undefined ? {} : { error }),
    ...(usage === undefined ? {} : { usage }),
  };
};
