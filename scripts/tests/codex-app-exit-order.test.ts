import { expect, spyOn, test } from "bun:test";
import type { ChildExit, ChildHandle } from "../src/driver-kit/contract.ts";
import { startRpcChild } from "../src/driver-kit/rpc-child.ts";

// A child reaped before its last line is read: stdout is a file the tail reads after the process
// is gone, so on a slow machine the exit can win. The frame it wrote last must still be seen.
test("a frame read after the harness was reaped still reaches the turn", async () => {
  const exit = Promise.withResolvers<ChildExit>();
  const late = Promise.withResolvers<void>();
  const lines = async function* (): AsyncGenerator<string> {
    await late.promise;
    yield JSON.stringify({ method: "error", params: { message: "the server's text" } });
  };
  const handle: ChildHandle = {
    pid: 0,
    exited: exit.promise,
    stdin: undefined,
    lines: lines(),
    stderr: async () => "",
  };
  const child = startRpcChild(handle, { model: "m", reasoning: undefined });
  const seen = child.expect((frame) => (frame["method"] === "error" ? frame : undefined));

  exit.resolve({ code: 1, signal: null });
  await exit.promise;
  late.resolve();

  expect(await seen).toMatchObject({ params: { message: "the server's text" } });
});

test("an expect still resolves at the exit when a listener threw on a frame", async () => {
  const exit = Promise.withResolvers<ChildExit>();
  const lines = async function* (): AsyncGenerator<string> {
    yield JSON.stringify({ method: "boom" });
  };
  const handle: ChildHandle = {
    pid: 0,
    exited: exit.promise,
    stdin: undefined,
    lines: lines(),
    stderr: async () => "",
  };
  const logged = spyOn(console, "error").mockImplementation(() => undefined);
  const child = startRpcChild(handle, { model: "m", reasoning: undefined });
  child.listen(() => {
    throw new Error("a listener broke");
  });
  const ended = child.expect(() => undefined);

  exit.resolve({ code: 0, signal: null });

  expect(await ended).toBeUndefined();
  expect(String(logged.mock.calls[0]?.[1])).toContain("a listener broke");
  logged.mockRestore();
});
