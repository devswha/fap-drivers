import { followed, type Prompt } from "./content.ts";
import { schemaMismatch } from "./schema-check.ts";

const ASK =
  "Answer with one JSON value that satisfies this schema, in a fenced json block at the end of your reply:";

/** The prompt followed by the request for an answer the schema satisfies, as text and as a block. */
export const withSchema = (prompt: Prompt, schema: unknown): Prompt =>
  followed(prompt, `${ASK}\n${JSON.stringify(schema, null, 2)}`);

export type Parsed =
  | { readonly kind: "value"; readonly value: unknown }
  | { readonly kind: "error"; readonly error: string };

const FENCE = /```json[^\n]*\n([\s\S]*?)```/g;

// Only the last fenced block counts, or the whole answer when it has none; an earlier block is
// never substituted for an invalid last one.
export const parseStructured = (response: string): Parsed => {
  const blocks = [...response.matchAll(FENCE)].map((match) => match[1] ?? "");
  const text = blocks.at(-1) ?? response;
  try {
    return { kind: "value", value: JSON.parse(text) };
  } catch (error) {
    if (error instanceof SyntaxError) {
      return { kind: "error", error: `the answer has no valid JSON value: ${error.message}` };
    }
    throw error;
  }
};

/** The answer's JSON value only when it satisfies the schema the prompt asked for. */
export const checkStructured = (response: string, schema: unknown): Parsed => {
  const parsed = parseStructured(response);
  if (parsed.kind === "error") return parsed;
  const mismatch = schemaMismatch(parsed.value, schema);
  return mismatch === undefined
    ? parsed
    : {
        kind: "error",
        error: `the answer's JSON value does not satisfy json_schema at ${mismatch.path}: ${mismatch.problem}`,
      };
};
