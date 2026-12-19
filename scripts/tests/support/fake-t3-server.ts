#!/usr/bin/env bun
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { recordFact } from "../../src/conformance/protocol.ts";
import { asText, isRecord, type Json } from "../../src/core/disk/files.ts";
import { env } from "./fake-t3-store.ts";
import { callTool, Refused, type McpSession } from "./fake-t3-tools.ts";

// A stand-in for a running T3 Code 0.1.13 server, for the t3code driver's tests and the
// conformance kit. It listens on a free loopback port and writes the runtime record T3's own CLI
// reads (`$T3CODE_HOME/userdata/server-runtime.json`), answers the OAuth endpoints of the headless
// sign-in (owner sessions are the files fake-t3-cli.ts writes under `$T3CODE_HOME/fake-owner/`)
// and serves `/mcp` with the tools of fake-t3-tools.ts. Its own switches:
//   FAKE_T3_VERSION=<v>     the version it reports (default 0.1.13)
//   FAKE_T3_NO_APPROVAL=1   no OAuth approval: the sign-in falls back to an mcp-client session
//   FAKE_T3_DROP_ONCE=<f>   while file <f> exists, the first launch or send is carried out but its
//                           answer is dropped (the connection closes); the file is removed

const home = env["T3CODE_HOME"] ?? join(env["HOME"] ?? ".", ".t3");
const version = env["FAKE_T3_VERSION"] ?? "0.1.13";
const tokens = new Map<string, string>();
const codes = new Map<string, { readonly challenge: string; readonly access: string }>();
const sessions = new Map<string, McpSession>();

const json = (body: unknown, status = 200, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });

const bearer = (request: Request): string | undefined =>
  request.headers.get("authorization")?.replace(/^Bearer /, "");

const ownerValid = (token: string | undefined): boolean => {
  const dir = join(home, "fake-owner");
  if (token === undefined || !existsSync(dir)) return false;
  return readdirSync(dir).some((name) => readFileSync(join(dir, name), "utf8") === token);
};

const mcpClient = (token: string | undefined): boolean =>
  token !== undefined &&
  (tokens.has(token) || existsSync(join(home, "fake-mcp", Bun.hash(token).toString())));

const oauth = async (path: string, request: Request): Promise<Response> => {
  if (env["FAKE_T3_NO_APPROVAL"] === "1") return json({ error: "not_found" }, 404);
  if (path === "/oauth/mcp/register") return json({ client_id: crypto.randomUUID() }, 201);
  if (path === "/oauth/mcp/revoke") {
    tokens.delete(new URLSearchParams(await request.text()).get("token") ?? "");
    return json({});
  }
  if (path === "/oauth/mcp/token") {
    const form = new URLSearchParams(await request.text());
    const granted = codes.get(form.get("code") ?? "");
    const verifier = form.get("code_verifier") ?? "";
    const challenge = new Bun.CryptoHasher("sha256").update(verifier).digest("base64url");
    if (granted === undefined || granted.challenge !== challenge)
      return json({ error: "invalid_grant" }, 400);
    const token = crypto.randomUUID();
    tokens.set(token, granted.access);
    return json({ access_token: token, token_type: "Bearer", expires_in: 2_592_000 });
  }
  if (!ownerValid(bearer(request))) return json({ error: "unauthorized" }, 401);
  const body: unknown = await request.json();
  if (!isRecord(body)) return json({ error: "invalid_request" }, 400);
  if (path === "/oauth/mcp/approval") {
    return json({
      csrfToken: "csrf",
      oneClickAccess: [
        "read-only",
        "approval-required",
        "auto-accept-edits",
        "auto",
        "full-access",
      ],
    });
  }
  const authorization = isRecord(body["authorization"]) ? body["authorization"] : {};
  const decision = isRecord(body["decision"]) ? body["decision"] : {};
  const code = crypto.randomUUID();
  codes.set(code, {
    challenge: asText(authorization["code_challenge"]) ?? "",
    access: asText(decision["access"]) ?? "",
  });
  const back = new URL(asText(authorization["redirect_uri"]) ?? "http://127.0.0.1/");
  back.searchParams.set("code", code);
  back.searchParams.set("state", asText(authorization["state"]) ?? "");
  return json({ redirectTo: back.href });
};

const dropOnce = (name: string): boolean => {
  const fault = env["FAKE_T3_DROP_ONCE"];
  if (
    fault === undefined ||
    !existsSync(fault) ||
    (name !== "t3_thread_launch" && name !== "t3_thread_send")
  )
    return false;
  rmSync(fault);
  return true;
};

const mcp = async (request: Request): Promise<Response> => {
  if (!mcpClient(bearer(request))) return json({ error: "unauthorized" }, 401);
  const message: unknown = await request.json();
  if (!isRecord(message)) return json({ error: "invalid_request" }, 400);
  const method = asText(message["method"]);
  const params: Json = isRecord(message["params"]) ? message["params"] : {};
  const id = message["id"];
  if (method === "initialize") {
    const sessionId = crypto.randomUUID();
    sessions.set(sessionId, { launched: false, started: new Set(), resumed: new Set() });
    recordFact(env, { kind: "ready" });
    const result = {
      protocolVersion: "2025-06-18",
      capabilities: { tools: {} },
      serverInfo: { name: "T3 Code", version },
    };
    return json({ jsonrpc: "2.0", id, result }, 200, { "mcp-session-id": sessionId });
  }
  if (id === undefined) return new Response(null, { status: 202 });
  const session = sessions.get(request.headers.get("mcp-session-id") ?? "");
  if (session === undefined || method !== "tools/call")
    return json({ jsonrpc: "2.0", id, error: { code: -32600, message: "no session" } });
  const name = asText(params["name"]) ?? "";
  const args = isRecord(params["arguments"]) ? params["arguments"] : {};
  try {
    const value = await callTool(session, name, args);
    if (dropOnce(name)) return new Response("dropped", { status: 502 });
    return json({
      jsonrpc: "2.0",
      id,
      result: {
        content: [{ type: "text", text: JSON.stringify(value) }],
        structuredContent: value,
      },
    });
  } catch (error) {
    if (!(error instanceof Refused)) throw error;
    const text = JSON.stringify({ code: error.code, message: error.message });
    return json({
      jsonrpc: "2.0",
      id,
      result: { isError: true, content: [{ type: "text", text }] },
    });
  }
};

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch: (request) => {
    const path = new URL(request.url).pathname;
    if (path === "/mcp") return mcp(request);
    if (path.startsWith("/oauth/mcp/")) return oauth(path, request);
    return json({ error: "not_found" }, 404);
  },
});

const record = join(home, "userdata", "server-runtime.json");
mkdirSync(join(home, "userdata"), { recursive: true });
const origin = `http://127.0.0.1:${server.port}`;
const state = {
  version: 1,
  pid: process.pid,
  port: server.port,
  origin,
  startedAt: new Date().toISOString(),
  serverVersion: version,
};
writeFileSync(`${record}.tmp`, `${JSON.stringify(state)}\n`);
renameSync(`${record}.tmp`, record);
