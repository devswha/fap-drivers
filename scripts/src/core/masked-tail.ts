import type { Readable } from "node:stream";
import { appendText } from "./publication.ts";
import { lineRedactor, type Redactor } from "./redact.ts";
import type { Tail } from "./tail.ts";

// The file, the per-turn RPC copy and the driver's reducer consume the same masked stream, and
// every piece of it is kept through publication.ts.

/** Copies `stream` into `path` through `redactor`; nothing it holds back reaches the file early. */
export const redactInto = async (
  stream: AsyncIterable<Uint8Array | string>,
  path: string,
  redactor: Redactor,
): Promise<void> => {
  const decoder = new TextDecoder();
  await appendText(path, "");
  for await (const chunk of stream) {
    const text =
      typeof chunk === "string"
        ? decoder.decode() + chunk
        : decoder.decode(chunk, { stream: true });
    const out = redactor.push(text);
    if (out !== "") await appendText(path, out);
  }
  const rest = redactor.push(decoder.decode()) + redactor.end();
  if (rest !== "") await appendText(path, rest);
};

export const maskedTail = (
  reader: Readable,
  path: string,
  onLine: (line: string) => void,
  values: readonly string[],
  rewrite: (line: string) => string = (line) => line,
): Tail => {
  const masked = lineRedactor(values);
  const queue: string[] = [];
  let ended = false;
  let wake: (() => void) | undefined;
  const decoder = new TextDecoder();
  // A line's encoded fields are rewritten first, on the raw line, so the text pass never writes its
  // mark inside base64 (which would decode to neither the value nor the mark).
  let raw = "";
  const rewritten = (text: string, last: boolean): string => {
    const split = (raw + text).split("\n");
    raw = split.pop() ?? "";
    const whole = split.map((line) => `${rewrite(line)}\n`).join("");
    if (!last || raw === "") return whole;
    const tail = rewrite(raw);
    raw = "";
    return whole + tail;
  };
  let kept = "";
  const keep = async (text: string): Promise<void> => {
    if (text === "") return;
    await appendText(path, text);
    const whole = (kept + text).split("\n");
    kept = whole.pop() ?? "";
    for (const line of whole) onLine(line);
    queue.push(...whole);
    if (whole.length > 0) wake?.();
  };
  const pump = async (): Promise<void> => {
    try {
      await appendText(path, "");
      for await (const chunk of reader) {
        const text = typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
        await keep(masked.push(rewritten(text, false)));
      }
      await keep(masked.push(rewritten(decoder.decode(), true)) + masked.end());
      if (kept !== "") {
        onLine(kept);
        queue.push(kept);
      }
    } finally {
      ended = true;
      wake?.();
    }
  };
  const drained = pump();
  async function* lines(): AsyncGenerator<string> {
    for (;;) {
      const line = queue.shift();
      if (line !== undefined) {
        yield line;
        continue;
      }
      if (ended) return;
      await new Promise<void>((resolve) => {
        wake = resolve;
      });
      wake = undefined;
    }
  }
  return { lines: lines(), drained };
};
