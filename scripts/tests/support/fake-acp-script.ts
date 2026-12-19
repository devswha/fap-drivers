type Json = Readonly<Record<string, unknown>>;

const isJson = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

// The stand-in's `script` option, on either version: steps each turn runs before it answers.
// `{ send }` writes a frame and, when it is a request, waits for the host's reply, unless
// `wait: false`; `{ await: id }` waits for the reply to an earlier request. "$sessionId" and
// "$terminalId" in a frame are the turn's session and the terminal the last reply named.
export const scripted = (emit: (frame: Json) => void) => {
  const replies = new Map<unknown, Json>();
  const waiting = new Map<unknown, (frame: Json) => void>();
  const replyTo = (id: unknown): Promise<Json> => {
    const got = replies.get(id);
    return got === undefined
      ? new Promise((resolve) => waiting.set(id, resolve))
      : Promise.resolve(got);
  };
  return {
    /** Takes the host's reply to a request of the script's; false for any other frame. */
    heard: (frame: unknown): boolean => {
      if (!isJson(frame) || frame["method"] !== undefined || frame["id"] === undefined)
        return false;
      replies.set(frame["id"], frame);
      waiting.get(frame["id"])?.(frame);
      return true;
    },
    run: async (steps: readonly Json[], sessionId: string): Promise<void> => {
      let terminal = "";
      for (const step of steps) {
        if (step["await"] !== undefined) {
          await replyTo(step["await"]);
          continue;
        }
        const text = JSON.stringify(step["send"])
          .replaceAll('"$sessionId"', JSON.stringify(sessionId))
          .replaceAll('"$terminalId"', JSON.stringify(terminal));
        const frame: unknown = JSON.parse(text);
        if (!isJson(frame)) continue;
        emit(frame);
        if (frame["id"] === undefined || step["wait"] === false) continue;
        const result = (await replyTo(frame["id"]))["result"];
        if (isJson(result) && typeof result["terminalId"] === "string")
          terminal = result["terminalId"];
      }
    },
  };
};
