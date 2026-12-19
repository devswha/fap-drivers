import { WAIT_MS } from "./client.ts";

// Reads the child's output until `done` holds for what it printed, within a bounded time.
export const readUntil = async (
  stream: ReadableStream<Uint8Array>,
  done: (text: string) => boolean,
): Promise<string> => {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  const timeout = Promise.withResolvers<"timeout">();
  const timer = setTimeout(() => {
    timeout.resolve("timeout");
  }, WAIT_MS);
  let text = "";
  try {
    while (!done(text)) {
      const chunk = await Promise.race([reader.read(), timeout.promise]);
      if (chunk === "timeout" || chunk.done) throw new Error(`stopped after: ${text}`);
      text += decoder.decode(chunk.value);
    }
    return text;
  } finally {
    clearTimeout(timer);
    reader.releaseLock();
  }
};
