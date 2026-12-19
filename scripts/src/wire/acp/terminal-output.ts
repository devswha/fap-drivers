import { bytesRedactor, VALUE_START } from "../../core/redaction/redact.ts";
import type { VocabularyBody } from "../../core/events/vocabulary.ts";

/** What a terminal keeps of its output for terminal/output: masked, at most `limit` bytes. */
export type KeptOutput = {
  readonly limit: number | undefined;
  output: Buffer;
  truncated: boolean;
};

// Bytes kept from the end, starting at a character's first byte (never a UTF-8 continuation byte).
const keepTail = (bytes: Buffer, limit: number): Buffer => {
  let cut = bytes.length - limit;
  while (cut < bytes.length && ((bytes[cut] ?? 0) & 0xc0) === 0x80) cut++;
  return bytes.subarray(cut);
};

// A chunk event is base64, which no text masker reads, so the bytes are masked before they are
// encoded, each stream on its own so a value cut between two reads is still found. The output
// kept for terminal/output is those masked bytes too: a byte limit cutting a raw value's head
// off would leave a tail no masker recognizes, which the agent could repeat into the log.
export const pumpOutput = async (
  hide: readonly string[],
  tell: (event: VocabularyBody) => void,
  id: string,
  terminal: KeptOutput,
  stream: ReadableStream<Uint8Array>,
): Promise<void> => {
  const redactor = bytesRedactor(hide);
  const kept = (bytes: Buffer) => {
    if (bytes.length === 0) return;
    const joined = Buffer.concat([terminal.output, bytes]);
    const { limit } = terminal;
    if (limit !== undefined && joined.length > limit) {
      terminal.output = keepTail(joined, limit);
      terminal.truncated = true;
    } else {
      terminal.output = joined;
    }
    // The bytes as they came, masked, base64 (the event's contract): output need not be UTF-8.
    tell({ kind: "terminal_chunk", terminal_id: id, data: bytes.toString("base64") });
  };
  for await (const chunk of stream) kept(redactor.push(chunk));
  // What is still held when the stream ends may begin a value: written as the mark, never in
  // part, once it matches at least 8 characters of one (or all of a shorter one); a shorter
  // match is taken as the output's own last characters (`printf v1.2.3`) and goes out as written.
  kept(redactor.close(VALUE_START));
};
