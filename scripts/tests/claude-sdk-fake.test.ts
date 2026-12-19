import { expect, test } from "bun:test";
import { PassThrough, Writable } from "node:stream";
import { isRecord, type Json } from "../src/core/disk/files.ts";
import type { SdkSpawned, SdkUserMessage } from "../src/drivers/claude-sdk/load.ts";
import { query } from "./support/fake-claude-sdk/sdk.ts";

// Claude Code's input: it hands each frame to `onFrame`, and once closed a write fails at once, as a
// write to a pipe whose reader has gone does.
class Input extends Writable {
  shut = false;
  readonly onFrame: (frame: Json) => void;
  constructor(onFrame: (frame: Json) => void) {
    super();
    this.onFrame = onFrame;
  }
  override _write(chunk: Buffer, _encoding: BufferEncoding, done: () => void): void {
    const frame: unknown = JSON.parse(chunk.toString());
    if (isRecord(frame)) this.onFrame(frame);
    done();
  }
  override write(chunk: unknown): boolean {
    if (this.shut) throw new Error("EPIPE: broken pipe, write");
    return super.write(String(chunk));
  }
}

async function* noPrompt(): AsyncGenerator<SdkUserMessage> {}

test("a control request Claude Code can no longer read is refused once, with nothing left to reject at its exit", async () => {
  const stdout = new PassThrough();
  const stdin = new Input((frame) => {
    const request = frame["request"];
    if (!isRecord(request) || request["subtype"] !== "initialize") return;
    const response = { subtype: "success", request_id: frame["request_id"], response: {} };
    stdout.write(`${JSON.stringify({ type: "control_response", response })}\n`);
  });
  const spawned: SdkSpawned = {
    stdin,
    stdout,
    killed: false,
    exitCode: null,
    kill: () => true,
    on: () => undefined,
    once: () => undefined,
    off: () => undefined,
  };
  const conversation = query({
    prompt: noPrompt(),
    options: { spawnClaudeCodeProcess: () => spawned },
  });
  await conversation.accountInfo();
  stdin.shut = true;

  const refused = await conversation.interrupt().then(
    () => undefined,
    (error: unknown) => error,
  );
  stdout.end();
  const rest: unknown[] = [];
  for await (const frame of conversation) rest.push(frame);

  expect(String(refused)).toContain("EPIPE");
  expect(rest).toEqual([]);
});
