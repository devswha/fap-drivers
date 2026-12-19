import { expect, test } from "bun:test";
import { askOver, type Link } from "../src/drivers/codex-app/client.ts";
import { observeStdio } from "../src/drivers/codex-app/stdio.ts";
import type { Frame } from "../src/driver-kit/specs.ts";

const pipe = () => {
  let output: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      output = controller;
    },
  });
  return {
    stream,
    write: (line: string) => output.enqueue(new TextEncoder().encode(line)),
    end: () => output.close(),
  };
};

test("a short probe receives its last complete reply even when exit arrives first", async () => {
  const stdout = pipe();
  const stderr = pipe();
  const exit = Promise.withResolvers<number>();
  const listeners = new Set<(frame: Frame) => void>();
  const closed = observeStdio(
    { stdout: stdout.stream, stderr: stderr.stream, exited: exit.promise },
    (frame) => {
      for (const listener of listeners) listener(frame);
    },
  );
  const link: Link = {
    closed,
    listen: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    send: (frame) => {
      stderr.end();
      exit.resolve(0);
      // Deliver stdout on the next event-loop turn, after the exit microtasks.
      setImmediate(() => {
        stdout.write(`${JSON.stringify({ id: frame["id"], result: { models: [] } })}\n`);
        stdout.end();
      });
    },
    close: async () => {
      await closed;
    },
  };
  const reply = await askOver(link)((id) => ({
    send: { id, method: "model/list" },
    match: (frame) => frame["id"] === id,
  }));
  expect(reply["result"]).toEqual({ models: [] });
  await link.close();
  expect(listeners.size).toBe(0);
});

test("stderr has an active reader before exit and retains only its diagnostic tail", async () => {
  const stdout = pipe();
  const stderr = pipe();
  const exit = Promise.withResolvers<number>();
  const closed = observeStdio(
    { stdout: stdout.stream, stderr: stderr.stream, exited: exit.promise },
    () => {},
  );
  const reading = stderr.stream.locked;
  stderr.write("discarded" + "x".repeat(4096));
  stderr.write("end\n");
  stderr.end();
  stdout.end();
  exit.resolve(1);
  expect(await closed).toBe(`codex app-server exited with code 1: ${"x".repeat(997)}end`);
  expect(reading).toBe(true);
});
