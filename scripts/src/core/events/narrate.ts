import type { HarnessEvent, Usage } from "../../driver-kit/contract.ts";
import type { EventBody, EventLog } from "./events.ts";
import { tallyFailures, type Failures } from "../thread-store/failures.ts";
import { asText, isRecord } from "../disk/files.ts";
import type { TurnId } from "../primitives/ids.ts";
import { assertNever } from "../primitives/result.ts";
import type { ContentBlock } from "../content/content.ts";
import type { ToolCallContent, VocabularyBody } from "./vocabulary.ts";

export type Narrator = {
  readonly emit: (event: HarnessEvent) => void;
  /** Writes the text gathered so far as one `assistant` event and its message. */
  readonly flush: () => void;
  /** The turn's failed tool calls so far, folded as their events pass. */
  readonly failures: () => Failures;
};

type ToolCall = Extract<VocabularyBody, { readonly kind: "tool_call" }>;
type Message = Extract<VocabularyBody, { readonly kind: "message" | "message_chunk" }>;

// The text a list of content blocks or tool call contents says, other blocks left out.
const textOf = (blocks: readonly (ContentBlock | ToolCallContent)[]): string =>
  blocks.map((block) => saidBy(block)).join("");

const saidBy = (block: Readonly<Record<string, unknown>>): string => {
  if (block["type"] === "text") return asText(block["text"]) ?? "";
  const inner = block["content"];
  return block["type"] === "content" && isRecord(inner) ? saidBy(inner) : "";
};

const usageOf = (event: Extract<VocabularyBody, { kind: "usage" }>): Usage | undefined => {
  const { input_tokens, output_tokens, thinking_tokens, cache_read_tokens, total_tokens } = event;
  if (input_tokens === undefined || output_tokens === undefined || total_tokens === undefined)
    return undefined;
  return {
    input_tokens,
    output_tokens,
    thinking_tokens: thinking_tokens ?? 0,
    cache_read_tokens: cache_read_tokens ?? 0,
    ...(event.cache_write_tokens === undefined
      ? {}
      : { cache_write_tokens: event.cache_write_tokens }),
    total_tokens,
  };
};

const ENDED = new Set(["completed", "failed", "cancelled"]);

// The one writer of a turn's events. A harness streams its answer in pieces: consecutive text
// pieces are joined into one `assistant` line, written when a tool starts or the turn ends. Every
// event is written in both vocabularies: today's lines exactly as before, and beside them the
// entity vocabulary marked `v: 2`. A driver may tell either one, and the other is derived here,
// so every driver's thread has both. Entity ids this writer mints are `<turn>-<n>`.
export const narrate = (log: EventLog, turn_id: TurnId): Narrator => {
  const tally = tallyFailures();
  const write = (body: EventBody): void => {
    log.append(turn_id, body);
  };
  const tell = (event: VocabularyBody): void => {
    log.append(turn_id, { v: 2, ...event });
  };
  let minted = 0;
  const mint = (): string => `${turn_id}-${(minted += 1)}`;
  // `text` is today's pending `assistant` line; `untold` the part of it no message carries yet.
  let text = "";
  let untold = "";
  let thought: string | undefined;
  const tools = new Map<string, { readonly name: string; ended: boolean }>();
  const chunked = new Set<string>();

  const flush = (): void => {
    if (text !== "") write({ kind: "assistant", text });
    text = "";
    if (untold === "") return;
    const content = { type: "text", text: untold };
    tell({ kind: "message_chunk", message_id: mint(), role: "assistant", content });
    untold = "";
  };

  const toolStarted = (id: string, name: string, input: unknown): void => {
    flush();
    tools.set(id, { name, ended: false });
    tally.started({ type: "tool_start", id, name, input });
    write({ kind: "tool", name, content: input === undefined ? "" : JSON.stringify(input) });
  };
  const toolEnded = (id: string, output: string, failed?: boolean, exit_code?: number): void => {
    const tool = tools.get(id);
    if (tool !== undefined) tool.ended = true;
    tally.ended({
      type: "tool_end",
      id,
      output,
      ...(failed === undefined ? {} : { failed }),
      ...(exit_code === undefined ? {} : { exit_code }),
    });
    write({
      kind: "tool",
      name: tool?.name ?? id,
      content: output,
      ...(failed === undefined ? {} : { failed }),
    });
  };

  const fromMessage = (event: Message): void => {
    if (event.kind === "message" && chunked.has(event.message_id)) return;
    if (event.kind === "message_chunk") chunked.add(event.message_id);
    const said = textOf(event.kind === "message" ? (event.content ?? []) : [event.content]);
    if (said === "") return;
    if (event.role === "assistant") text += said;
    if (event.role === "thought") write({ kind: "thinking", text: said });
  };
  const fromToolCall = (event: ToolCall): void => {
    const id = event.tool_call_id;
    if (!tools.has(id)) toolStarted(id, event.name ?? event.title ?? id, event.raw_input);
    if (event.status === undefined || !ENDED.has(event.status) || tools.get(id)?.ended === true)
      return;
    const raw =
      event.raw_output === undefined
        ? ""
        : typeof event.raw_output === "string"
          ? event.raw_output
          : JSON.stringify(event.raw_output);
    const output = event.content === undefined ? raw : textOf(event.content);
    // Only a call that ended `failed` is a failure: one an interrupt cut short is not.
    toolEnded(id, output, event.status === "failed");
  };
  const fromVocabulary = (event: VocabularyBody): void => {
    tell(event);
    switch (event.kind) {
      case "message":
      case "message_chunk":
        fromMessage(event);
        return;
      case "tool_call":
        fromToolCall(event);
        return;
      case "usage": {
        const usage = usageOf(event);
        const cost = event.cost?.currency === "USD" ? { cost_usd: event.cost.amount } : {};
        if (usage !== undefined) write({ kind: "usage", usage, ...cost });
        return;
      }
      case "notice": {
        const { title, description } = event;
        write({
          kind: "notice",
          text: description === undefined ? title : `${title}: ${description}`,
        });
        return;
      }
      case "peer_message":
      case "peer_message_chunk":
      case "tool_call_chunk":
      case "terminal":
      case "terminal_chunk":
      case "plan":
      case "plan_removed":
      case "state":
      case "info":
      case "config":
      case "commands":
      case "compaction":
      case "compaction_chunk":
      case "subagent":
      case "request":
      case "request_resolved":
      case "replay_complete":
      case "other":
        return;
      default:
        assertNever(event);
    }
  };

  const emit = (event: HarnessEvent): void => {
    if (event.type !== "thinking") thought = undefined;
    switch (event.type) {
      case "text":
        text += event.text;
        untold += event.text;
        return;
      case "thinking": {
        write({ kind: "thinking", text: event.text });
        thought ??= mint();
        const content = { type: "text", text: event.text };
        tell({ kind: "message_chunk", message_id: thought, role: "thought", content });
        return;
      }
      case "tool_start":
        toolStarted(event.id, event.name, event.input);
        tell({
          kind: "tool_call",
          tool_call_id: event.id,
          name: event.name,
          title: event.name,
          status: "in_progress",
          ...(event.input === undefined ? {} : { raw_input: event.input }),
        });
        return;
      case "tool_end": {
        const output = event.output ?? "";
        toolEnded(event.id, output, event.failed, event.exit_code);
        tell({
          kind: "tool_call",
          tool_call_id: event.id,
          status: event.failed === true ? "failed" : "completed",
          ...(output === ""
            ? {}
            : { content: [{ type: "content", content: { type: "text", text: output } }] }),
        });
        return;
      }
      case "usage":
        write({
          kind: "usage",
          usage: event.usage,
          ...(event.cost_usd === undefined ? {} : { cost_usd: event.cost_usd }),
        });
        tell({
          kind: "usage",
          ...event.usage,
          ...(event.cost_usd === undefined
            ? {}
            : { cost: { amount: event.cost_usd, currency: "USD" } }),
        });
        return;
      case "notice":
        write({ kind: "notice", text: event.text });
        tell({ kind: "notice", severity: "info", title: event.text });
        return;
      case "vocabulary":
        if (event.replayed === true) tell(event.event);
        else fromVocabulary(event.event);
        return;
      default:
        assertNever(event);
    }
  };
  return { emit, flush, failures: tally.failures };
};
