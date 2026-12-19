#!/usr/bin/env bun
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// A stand-in for the `t3` command, as much of it as the headless sign-in uses:
//   t3 auth session issue [--ttl <t>] [--label <l>] [--subject mcp-client] --json
//   t3 auth session revoke <session id>
// An owner session is a file under `$T3CODE_HOME/fake-owner/` that fake-t3-server.ts reads; an
// mcp-client session is a file under `$T3CODE_HOME/fake-mcp/`. FAKE_T3_REFUSE=1 refuses to issue.

const env = process.env;
const home = env["T3CODE_HOME"] ?? join(env["HOME"] ?? ".", ".t3");
const args = process.argv.slice(2);
const [area, noun, verb] = args;

if (area !== "auth" || noun !== "session") {
  process.stderr.write(`fake t3: unknown command ${args.join(" ")}\n`);
  process.exit(64);
}
if (verb === "revoke") {
  const id = args[3] ?? "none";
  rmSync(join(home, "fake-owner", id), { force: true });
  const mcpIdFile = join(home, "fake-mcp-ids", id);
  if (existsSync(mcpIdFile)) {
    rmSync(join(home, "fake-mcp", readFileSync(mcpIdFile, "utf8").trim()), { force: true });
    rmSync(mcpIdFile, { force: true });
  }
  process.stdout.write(`Revoked session ${args[3] ?? ""}.\n`);
  process.exit(0);
}
if (verb !== "issue" || env["FAKE_T3_REFUSE"] === "1") {
  process.stderr.write("fake t3: refused\n");
  process.exit(1);
}
const subject = args[args.indexOf("--subject") + 1];
const sessionId = crypto.randomUUID();
const token = crypto.randomUUID();
const client = args.includes("--subject") && subject === "mcp-client";
const dir = join(home, client ? "fake-mcp" : "fake-owner");
mkdirSync(dir, { recursive: true });
const tokenHash = Bun.hash(token).toString();
writeFileSync(join(dir, client ? tokenHash : sessionId), token);
if (client) {
  const idsDir = join(home, "fake-mcp-ids");
  mkdirSync(idsDir, { recursive: true });
  writeFileSync(join(idsDir, sessionId), tokenHash);
}
process.stdout.write(
  `${JSON.stringify({ sessionId, token, subject: client ? "mcp-client" : "owner" })}\n`,
);
