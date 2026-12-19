#!/usr/bin/env bun
import { readFileSync } from "node:fs";

// A recorded ACP agent played back: REPLAY_ACP names a recording (fixtures/wire/*-acp-turn.ndjson,
// one frame per line, `__dir` "out" for what the client sent and "in" for what the agent sent).
// Each request the host sends answers with what the agent sent after the recorded request of the
// same method, the reply's id swapped for the host's; a line the recorder could not parse is
// skipped.

type Json = Readonly<Record<string, unknown>>;
const isJson = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const lines = readFileSync(process.env["REPLAY_ACP"] ?? "", "utf8")
  .split("\n")
  .flatMap((line): Json[] => {
    if (line.trim() === "") return [];
    const parsed: unknown = JSON.parse(line);
    return isJson(parsed) && typeof parsed["jsonrpc"] === "string" ? [parsed] : [];
  });

const used = new Set<number>();
const answer = (method: string, id: unknown): void => {
  const at = lines.findIndex(
    (line, index) => !used.has(index) && line["__dir"] === "out" && line["method"] === method,
  );
  if (at === -1) {
    if (id !== undefined)
      process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result: {} })}\n`);
    return;
  }
  used.add(at);
  const recorded = lines[at]?.["id"];
  for (const line of lines.slice(at + 1)) {
    if (line["__dir"] === "out") break;
    const { __dir: _dir, ...frame } = line;
    const out =
      frame["id"] === recorded && frame["method"] === undefined ? { ...frame, id } : frame;
    process.stdout.write(`${JSON.stringify(out)}\n`);
  }
};

for await (const line of console) {
  if (line.trim() === "") continue;
  const frame: unknown = JSON.parse(line);
  if (isJson(frame) && typeof frame["method"] === "string") answer(frame["method"], frame["id"]);
}
