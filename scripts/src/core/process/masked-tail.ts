import type { Readable } from "node:stream";
import { appendText } from "../redaction/publication.ts";
import type { EncodedStream } from "../../driver-kit/contract.ts";
import { lineRedactor, type Redactor } from "../redaction/redact.ts";
import type { Tail } from "../disk/tail.ts";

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
  encoded?: EncodedStream,
): Tail & { readonly flush: () => Promise<number> } => {
  const rewrite = (line: string): string => encoded?.line(line) ?? line;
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
    const tail = !last || raw === "" ? "" : rewrite(raw);
    if (last) raw = "";
    // At the end, what the encoder still holds goes out as lines of their own after the rest.
    const rest = last ? (encoded?.end() ?? "") : "";
    if (rest === "") return whole + tail;
    return `${whole}${tail}${tail === "" ? "" : "\n"}${rest}\n`;
  };
  let kept = "";
  let pushed = 0;
  // The child's output and a flush the driver asks for are kept one after the other, never mixed.
  let serial: Promise<unknown> = Promise.resolve();
  const inOrder = <T>(work: () => Promise<T>): Promise<T> => {
    const next = serial.then(work);
    serial = next.catch(() => undefined);
    return next;
  };
  const keep = async (text: string): Promise<void> => {
    if (text === "") return;
    await appendText(path, text);
    const whole = (kept + text).split("\n");
    kept = whole.pop() ?? "";
    for (const line of whole) onLine(line);
    queue.push(...whole);
    pushed += whole.length;
    if (whole.length > 0) wake?.();
  };
  const pump = async (): Promise<void> => {
    try {
      await appendText(path, "");
      for await (const chunk of reader) {
        const text = typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
        await inOrder(() => keep(masked.push(rewritten(text, false))));
      }
      await inOrder(() => keep(masked.push(rewritten(decoder.decode(), true)) + masked.end()));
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
  const flush = (): Promise<number> =>
    inOrder(async () => {
      const held = ended ? "" : (encoded?.flush() ?? "");
      if (held !== "") await keep(masked.push(`${held}\n`));
      return pushed;
    });
  return { lines: lines(), drained, flush };
};
