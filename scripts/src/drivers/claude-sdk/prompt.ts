import type { SdkUserMessage, Uuid } from "./load.ts";

export const userMessage = (text: string, uuid: Uuid, priority?: "next"): SdkUserMessage => ({
  type: "user",
  message: { role: "user", content: text },
  parent_tool_use_id: null,
  uuid,
  ...(priority === undefined ? {} : { priority }),
});

export const inputStream = () => {
  const queued: SdkUserMessage[] = [];
  let ended = false;
  let wake: (() => void) | undefined;
  async function* messages(): AsyncGenerator<SdkUserMessage> {
    for (;;) {
      const next = queued.shift();
      if (next !== undefined) yield next;
      else if (ended) return;
      else await new Promise<void>((resolve) => (wake = resolve));
    }
  }
  const poke = (): void => {
    wake?.();
    wake = undefined;
  };
  return {
    messages: messages(),
    push: (message: SdkUserMessage) => (queued.push(message), poke()),
    end: () => ((ended = true), poke()),
  };
};
