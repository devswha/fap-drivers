import { isRecord } from "../disk/files.ts";
import { Refusal } from "../primitives/result.ts";

/** What thread_create({ system_prompt }) takes: a text to append, or a text and its mode. */
export type SystemPrompt =
  | string
  | { readonly text: string; readonly mode?: "append" | "override" };

/** The instructions a thread gives its agent, as the record keeps them. */
export type ThreadPrompt = { readonly text: string; readonly mode: "append" | "override" };

/** A caller's system prompt in one form; an empty text is refused, as ACP refuses empty content. */
export const threadPrompt = (given: SystemPrompt): ThreadPrompt => {
  const prompt =
    typeof given === "string"
      ? { text: given, mode: "append" as const }
      : { text: given.text, mode: given.mode ?? "append" };
  if (prompt.text === "")
    throw new Refusal("invalid_arguments", "system_prompt must hold some text.", {
      details: { field: "system_prompt" },
    });
  return prompt;
};

/** A record's instructions, or undefined when it holds none. */
export const storedPrompt = (value: unknown): ThreadPrompt | undefined =>
  isRecord(value) &&
  typeof value["text"] === "string" &&
  (value["mode"] === "append" || value["mode"] === "override")
    ? { text: value["text"], mode: value["mode"] }
    : undefined;
