import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { asText, isRecord, type Json } from "../../src/core/disk/files.ts";
import type { Clock } from "../../src/core/primitives/clock.ts";
import type { Seams } from "../../src/drivers/t3code/connect.ts";

// An in-process T3 Code for the client's own tests: the network, the `t3` command and the process
// table are the functions the driver is handed, so a test sees every request and argv and moves
// time itself. Tools answer from `tools`; a tool answering `{ refuse: { code, message } }` fails.

export const ORIGIN = "http://t3.test:3773";

export type Tool = (args: Json) => unknown;

export type FakeT3 = {
  readonly seams: Seams;
  readonly argvs: (readonly string[])[];
  readonly requests: { readonly path: string; readonly body: string; readonly auth?: string }[];
  /** Forgets every MCP token, as a revoke or a server restart would. */
  readonly expire: () => void;
};

export const writeRuntime = (home: string, serverVersion = "0.1.13"): void => {
  mkdirSync(join(home, ".t3", "userdata"), { recursive: true });
  const record = {
    version: 1,
    pid: 4242,
    port: 3773,
    origin: ORIGIN,
    startedAt: "x",
    serverVersion,
  };
  writeFileSync(join(home, ".t3", "userdata", "server-runtime.json"), JSON.stringify(record));
};

const answer = (body: unknown, status = 200, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });

export const fakeT3 = (
  clock: Clock,
  options: {
    readonly tools?: Readonly<Record<string, Tool>>;
    readonly approval?: boolean;
    readonly refuseIssue?: boolean;
  } = {},
): FakeT3 => {
  const argvs: (readonly string[])[] = [];
  const requests: { path: string; body: string; auth?: string }[] = [];
  const owners = new Set<string>();
  const tokens = new Set<string>();
  let issued = 0;
  let exchanged = 0;
  const mcp = async (body: Json, auth: string | undefined): Promise<Response> => {
    if (auth === undefined || !tokens.has(auth)) return answer({ error: "unauthorized" }, 401);
    const params = isRecord(body["params"]) ? body["params"] : {};
    if (body["method"] === "initialize") {
      const result = { serverInfo: { name: "T3 Code", version: "0.1.13" } };
      return answer({ jsonrpc: "2.0", id: body["id"], result }, 200, { "mcp-session-id": "s1" });
    }
    if (body["id"] === undefined) return new Response(null, { status: 202 });
    const name = asText(params["name"]) ?? "";
    const tool = options.tools?.[name];
    const value: unknown =
      tool === undefined
        ? { refuse: { code: "invalid_request", message: `no ${name}` } }
        : await tool(isRecord(params["arguments"]) ? params["arguments"] : {});
    const refusal = isRecord(value) ? value["refuse"] : undefined;
    const result = isRecord(refusal)
      ? { isError: true, content: [{ type: "text", text: JSON.stringify(refusal) }] }
      : { content: [{ type: "text", text: JSON.stringify(value) }], structuredContent: value };
    return answer({ jsonrpc: "2.0", id: body["id"], result });
  };
  const fetch = async (url: string, init: RequestInit): Promise<Response> => {
    const path = new URL(url).pathname;
    const body = typeof init.body === "string" ? init.body : "";
    const headers = new Headers(init.headers);
    const auth = headers.get("authorization")?.replace(/^Bearer /, "");
    requests.push({ path, body, ...(auth === undefined ? {} : { auth }) });
    if (path === "/never") {
      return new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener("abort", () =>
          reject(new DOMException("aborted", "AbortError")),
        );
      });
    }
    if (path === "/mcp") return mcp(JSON.parse(body), auth);
    if (options.approval === false) return answer({ error: "not_found" }, 404);
    if (path === "/oauth/mcp/register") return answer({ client_id: "client-1" }, 201);
    if (path === "/oauth/mcp/token") {
      exchanged += 1;
      const token = `mcp-token-${exchanged}`;
      tokens.add(token);
      return answer({ access_token: token, token_type: "Bearer" });
    }
    if (path === "/oauth/mcp/revoke") {
      const revokedToken = new URLSearchParams(body).get("token") ?? "";
      tokens.delete(revokedToken);
      return answer({ revoked: true });
    }
    if (auth === undefined || !owners.has(auth)) return answer({ error: "unauthorized" }, 401);
    if (path === "/oauth/mcp/approval")
      return answer({
        csrfToken: "c",
        oneClickAccess: ["approval-required", "auto", "full-access"],
      });
    const parsed: unknown = JSON.parse(body);
    const authorization =
      isRecord(parsed) && isRecord(parsed["authorization"]) ? parsed["authorization"] : {};
    return answer({
      redirectTo: `http://127.0.0.1:53999/callback?code=c1&state=${asText(authorization["state"]) ?? ""}`,
    });
  };
  const run: Seams["run"] = async (argv) => {
    argvs.push(argv);
    if (argv.includes("revoke")) {
      const id = argv.at(-1) ?? "";
      owners.delete(id);
      tokens.delete(id);
      return { stdout: "", code: 0 };
    }
    if (options.refuseIssue === true) return { stdout: "", code: 1 };
    issued += 1;
    const token = `issued-token-${issued}`;
    if (argv.includes("mcp-client")) tokens.add(token);
    else owners.add(token);
    return { stdout: JSON.stringify({ token, sessionId: token }), code: 0 };
  };
  return {
    seams: { fetch, clock, run, alive: () => true },
    argvs,
    requests,
    expire: () => tokens.clear(),
  };
};
