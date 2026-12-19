#!/usr/bin/env bun
// Records an ACP agent's session for tests/fixtures/wire: run it in place of the agent, with the
// agent's own command after `--`. Every frame passes through unchanged and is appended to
// $ACP_RECORD as one line, `__dir` "out" for what the client sent and "in" for what the agent sent,
// the format tests/support/replay-acp.ts plays back. What would name the machine or the account is
// replaced as the line is written: $ACP_RECORD_WORK becomes /work, $HOME becomes /home/user, each
// UUID a fixed one in order of first sight, and an e-mail address <redacted>. Every process run
// through it appends to the same file, so probe first (harnesses()) and record the session after.
import { appendFileSync } from "node:fs";
import { homedir } from "node:os";

const given = process.argv.slice(2);
const command = given[0] === "--" ? given.slice(1) : given;
const file = process.env["ACP_RECORD"];
if (command.length === 0 || file === undefined)
  throw new Error("usage: ACP_RECORD=<file> acp-record.ts -- <agent command>");

const work = process.env["ACP_RECORD_WORK"];
const uuids = new Map<string, string>();
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/giu;
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/gu;
const sanitize = (line: string): string => {
  let out = work === undefined ? line : line.replaceAll(work, "/work");
  out = out.replaceAll(homedir(), "/home/user");
  out = out.replace(UUID, (id) => {
    const known = uuids.get(id.toLowerCase());
    if (known !== undefined) return known;
    const fixed = `00000000-0000-4000-8000-${String(uuids.size + 1).padStart(12, "0")}`;
    uuids.set(id.toLowerCase(), fixed);
    return fixed;
  });
  return out.replace(EMAIL, "<redacted>");
};
const record = (dir: "in" | "out", line: string): void => {
  if (line.trim() === "") return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return;
  appendFileSync(file, `${sanitize(JSON.stringify({ __dir: dir, ...parsed }))}\n`);
};

const agent = Bun.spawn(command, { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
const pump = async (
  from: ReadableStream<Uint8Array>,
  dir: "in" | "out",
  to: (chunk: Uint8Array) => void,
): Promise<void> => {
  let rest = "";
  const decoder = new TextDecoder();
  for await (const chunk of from) {
    to(chunk);
    rest += decoder.decode(chunk, { stream: true });
    const lines = rest.split("\n");
    rest = lines.pop() ?? "";
    for (const line of lines) record(dir, line);
  }
  record(dir, rest);
};
const fromClient = pump(Bun.stdin.stream(), "out", (chunk) => {
  void agent.stdin.write(chunk);
  void agent.stdin.flush();
}).then(() => agent.stdin.end());
const toClient = pump(agent.stdout, "in", (chunk) => {
  process.stdout.write(chunk);
});
for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.on(signal, () => {
    agent.kill(signal);
  });
const code = await agent.exited;
await toClient;
void fromClient;
process.exit(code);
