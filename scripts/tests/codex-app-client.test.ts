import { expect, test } from "bun:test";
import type { Frame } from "../src/driver-kit/specs.ts";
import { askOver, type Link } from "../src/drivers/codex-app/client.ts";

// A link in memory: what is sent is answered by `answer`, and the listeners still registered can be
// counted, so a test sees what a long conversation leaves behind.
const memoryLink = (answer: (frame: Frame) => Frame | undefined, failSend = false) => {
  const listeners = new Set<(frame: Frame) => void>();
  const closed = Promise.withResolvers<string>();
  const link: Link = {
    send: (frame) => {
      if (failSend) throw new Error("the pipe is gone");
      const reply = answer(frame);
      if (reply !== undefined)
        queueMicrotask(() => {
          for (const listener of [...listeners]) listener(reply);
        });
    },
    listen: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    closed: closed.promise,
    close: () => Promise.resolve(),
  };
  return { link, listeners, close: (why: string) => closed.resolve(why) };
};

const query = (id: string) => ({
  send: { id, method: "model/list" },
  match: (frame: Frame) => frame["id"] === id,
});

test("settled queries leave nothing on the link, and its end fails only the ones still waiting", async () => {
  const answered = memoryLink((frame) =>
    frame["id"] === "silent" ? undefined : { id: frame["id"], result: {} },
  );
  const ask = askOver(answered.link);
  for (let page = 0; page < 128; page += 1) await ask((id) => query(id));
  const waiting = ask(() => query("silent"));
  const listening = answered.listeners.size;
  answered.close("the server closed the connection");

  expect(listening).toBe(1);
  expect(String(await waiting.catch((error: unknown) => error))).toContain(
    "the server closed the connection",
  );
  expect(answered.listeners.size).toBe(0);
  expect(String(await ask((id) => query(id)).catch((error: unknown) => error))).toContain("closed");
});

test("a query whose send throws fails and leaves no listener behind", async () => {
  const broken = memoryLink(() => undefined, true);

  const failed = await askOver(broken.link)((id) => query(id)).catch((error: unknown) => error);

  expect(String(failed)).toContain("the pipe is gone");
  expect(broken.listeners.size).toBe(0);
});
