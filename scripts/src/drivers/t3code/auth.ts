import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Env } from "../../driver-kit/contract.ts";
import { asText, hasCode, isRecord } from "../../core/disk/files.ts";
import { post, type Wire } from "./mcp.ts";
import type { RuntimeMode } from "./client.ts";

// Signing in with no person (measured on 0.1.13): a short-lived owner session from `t3 auth
// session issue` approves an MCP client through T3's own OAuth endpoints at the highest access
// they offer, and is revoked at once. Where approval is not offered (a managed ceiling, an older
// server) a `--subject mcp-client` session stands in, held to approval-required. The bearer token
// lives in one 0600 file under the harness's state folder and nowhere else: never on an argv, in
// an environment, a thread file or a log.

/** Runs the `t3` command; its output is read, never shown. */
export type Run = (
  argv: readonly string[],
  env: Env,
) => Promise<{ readonly stdout: string; readonly code: number }>;

export type Grant = {
  readonly token: string;
  readonly access: RuntimeMode;
  readonly kind: "oauth" | "mcp-client";
  readonly sessionId?: string;
};

export class SignInRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SignInRefused";
  }
}

/** Most permissive first: the order T3's runtime modes cover one another. */
export const ACCESS: readonly RuntimeMode[] = [
  "full-access",
  "auto",
  "auto-accept-edits",
  "approval-required",
];

const REDIRECT = "http://127.0.0.1:53999/callback";
const LABEL = "fap-drivers t3code";

export const grantFile = (stateDir: string, origin: string): string =>
  join(
    stateDir,
    "t3code",
    `${new Bun.CryptoHasher("sha256").update(origin).digest("hex").slice(0, 16)}.json`,
  );

export const readGrant = (file: string): Grant | undefined => {
  let json: unknown;
  try {
    json = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    if (hasCode(error, "ENOENT") || error instanceof SyntaxError) return undefined;
    throw error;
  }
  if (!isRecord(json)) return undefined;
  const token = asText(json["token"]);
  const access = ACCESS.find((mode) => mode === json["access"]);
  const kind = json["kind"] === "mcp-client" ? "mcp-client" : "oauth";
  const sessionId = asText(json["sessionId"]);
  return token === undefined || access === undefined
    ? undefined
    : { token, access, kind, ...(sessionId === undefined ? {} : { sessionId }) };
};

/** Written whole under a temporary name and moved into place, mode 0600 before it holds anything. */
export const writeGrant = (file: string, grant: Grant): void => {
  mkdirSync(join(file, ".."), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}.tmp`;
  writeFileSync(temporary, "", { mode: 0o600 });
  chmodSync(temporary, 0o600);
  writeFileSync(temporary, JSON.stringify(grant));
  renameSync(temporary, file);
};

export const dropGrant = (file: string): void => {
  rmSync(file, { force: true });
};

type Issued = { readonly token: string; readonly sessionId: string };

const issue = async (run: Run, t3: string, env: Env, extra: readonly string[]): Promise<Issued> => {
  const argv = [t3, "auth", "session", "issue", "--label", LABEL, "--json", ...extra];
  const { stdout, code } = await run(argv, env);
  let json: unknown;
  try {
    json = JSON.parse(stdout);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  const token = isRecord(json) ? asText(json["token"]) : undefined;
  const sessionId = isRecord(json) ? asText(json["sessionId"]) : undefined;
  if (code !== 0 || token === undefined || sessionId === undefined) {
    throw new SignInRefused(`\`t3 auth session issue\` exited ${code} without a session`);
  }
  return { token, sessionId };
};

const base64url = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64url");

const jsonBody = async (
  wire: Wire,
  url: string,
  body: unknown,
  bearer?: string,
): Promise<{ readonly status: number; readonly body: unknown }> => {
  const posted = await post(wire, url, {
    headers: {
      "content-type": "application/json",
      ...(bearer === undefined ? {} : { authorization: `Bearer ${bearer}` }),
    },
    body: JSON.stringify(body),
  });
  let parsed: unknown;
  try {
    parsed = JSON.parse(posted.text);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  return { status: posted.status, body: parsed };
};

/** The approval flow at the highest access offered; undefined where the server offers none. */
const approved = async (wire: Wire, origin: string, owner: string): Promise<Grant | undefined> => {
  const at = (path: string): string => new URL(path, origin).href;
  const client = {
    client_name: LABEL,
    redirect_uris: [REDIRECT],
    token_endpoint_auth_method: "none",
  };
  const registered = await jsonBody(wire, at("/oauth/mcp/register"), client);
  const client_id = isRecord(registered.body) ? asText(registered.body["client_id"]) : undefined;
  if (registered.status >= 300 || client_id === undefined) return undefined;
  const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = base64url(new Bun.CryptoHasher("sha256").update(verifier).digest());
  const state = base64url(crypto.getRandomValues(new Uint8Array(12)));
  const resource = at("/mcp");
  const authorization = {
    response_type: "code",
    client_id,
    redirect_uri: REDIRECT,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state,
    resource,
  };
  const approval = await jsonBody(wire, at("/oauth/mcp/approval"), authorization, owner);
  const offered = isRecord(approval.body) ? approval.body["oneClickAccess"] : undefined;
  const csrfToken = isRecord(approval.body) ? asText(approval.body["csrfToken"]) : undefined;
  const access = ACCESS.find((mode) => Array.isArray(offered) && offered.includes(mode));
  if (approval.status >= 300 || csrfToken === undefined || access === undefined) return undefined;
  const decision = { _tag: "browser-session", access, csrfToken };
  const decided = await jsonBody(
    wire,
    at("/oauth/mcp/decision"),
    { authorization, decision },
    owner,
  );
  const redirect = isRecord(decided.body) ? asText(decided.body["redirectTo"]) : undefined;
  if (redirect === undefined)
    throw new SignInRefused("T3 Code answered the approval with no redirect");
  const back = new URL(redirect).searchParams;
  const code = back.get("code");
  if (back.get("state") !== state || code === null) {
    throw new SignInRefused(`T3 Code refused the approval: ${back.get("error") ?? "no code"}`);
  }
  const form = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    redirect_uri: REDIRECT,
    client_id,
    code_verifier: verifier,
    resource,
  });
  const exchanged = await post(wire, at("/oauth/mcp/token"), {
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: form.toString(),
  });
  const parsed: unknown = exchanged.status < 300 ? JSON.parse(exchanged.text) : undefined;
  const token = isRecord(parsed) ? asText(parsed["access_token"]) : undefined;
  if (token === undefined)
    throw new SignInRefused(`T3 Code refused the token exchange (HTTP ${exchanged.status})`);
  return { token, access, kind: "oauth" };
};

/** Signs in afresh; the owner session it borrows is revoked before this returns, however it ends. */
export const signIn = async (
  wire: Wire,
  run: Run,
  input: { readonly t3: string; readonly env: Env; readonly origin: string },
): Promise<Grant> => {
  const owner = await issue(run, input.t3, input.env, ["--ttl", "5m"]);
  let grant: Grant | undefined;
  try {
    grant = await approved(wire, input.origin, owner.token);
  } finally {
    await run([input.t3, "auth", "session", "revoke", owner.sessionId], input.env);
  }
  if (grant !== undefined) return grant;
  const fallback = await issue(run, input.t3, input.env, ["--subject", "mcp-client"]);
  return {
    token: fallback.token,
    access: "approval-required",
    kind: "mcp-client",
    sessionId: fallback.sessionId,
  };
};

/** Ends a stored sign-in on the server (OAuth or mcp-client session) and forgets it here. */
export const revokeGrant = async (
  wire: Wire,
  run: Run,
  input: {
    readonly t3: string;
    readonly env: Env;
    readonly origin: string;
    readonly file: string;
  },
): Promise<boolean> => {
  const grant = readGrant(input.file);
  if (grant === undefined) return false;
  try {
    if (grant.kind === "oauth") {
      await post(wire, new URL("/oauth/mcp/revoke", input.origin).href, {
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ token: grant.token }).toString(),
      });
    } else if (grant.sessionId !== undefined) {
      await run([input.t3, "auth", "session", "revoke", grant.sessionId], input.env);
    }
  } finally {
    dropGrant(input.file);
  }
  return true;
};
