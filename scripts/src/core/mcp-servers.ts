import { isRecord, type Json } from "./files.ts";
import { MIN_HANDED } from "./redact.ts";
import { Refusal } from "./result.ts";

// MCP servers a thread's agent connects to (plan 5.4, "MCP servers"). A caller gives each entry
// with its secrets in place, and each secret is kept the way a value handed in connect({ env }) is
// kept: never on disk. Before the call is admitted (ops/define.ts) every env and header value is
// taken out of the arguments and handed over under a name minted from its server's name and its
// own, and the arguments carry `{ "$handed": name }` in its place. So the record, the idempotency
// fingerprint and everything else written from the arguments hold only names, the runner's hide
// list masks the value in every event and result, and a runner started without the values cannot
// open the session: the send that would start one is refused first, naming the re-hand path.

export type McpTransport = "stdio" | "http" | "sse";
export const MCP_TRANSPORTS: readonly McpTransport[] = ["stdio", "http", "sse"];

/** An env variable or header: its value is the handed name the secret travels under. */
export type HeldPair = { readonly name: string; readonly value: { readonly $handed: string } };

/** An entry as a thread holds it. */
export type HeldServer =
  | {
      readonly type: "stdio";
      readonly name: string;
      readonly command: string;
      readonly args: readonly string[];
      readonly env: readonly HeldPair[];
    }
  | {
      readonly type: "http" | "sse";
      readonly name: string;
      readonly url: string;
      readonly headers: readonly HeldPair[];
    };

/** An entry with its secrets in place, as a runner sends it to the agent. */
export type McpServer =
  | (Omit<Extract<HeldServer, { type: "stdio" }>, "env"> & { readonly env: readonly Pair[] })
  | (Omit<Extract<HeldServer, { type: "http" | "sse" }>, "headers"> & {
      readonly headers: readonly Pair[];
    });
type Pair = { readonly name: string; readonly value: string };

type Given = { readonly name: string; readonly value: string };
/** An entry as a caller gives it to thread_create. */
export type McpServerInput =
  | {
      readonly type?: "stdio";
      readonly name: string;
      readonly command: string;
      readonly args?: readonly string[];
      readonly env?: readonly Given[];
    }
  | {
      readonly type: "http" | "sse";
      readonly name: string;
      readonly url: string;
      readonly headers?: readonly Given[];
    };
/** A value a caller re-hands to thread_send. */
export type McpValueInput = {
  readonly server: string;
  readonly name: string;
  readonly value: string;
};

/** The prefix of every minted name; a caller handing a name of omo's namespace is refused. */
export const MCP_PREFIX = "OMO_HARNESS_MCP_";

// One name per server and pair, whatever their order: the hex of both names, so a re-hand at a
// later send reaches the same name without the record.
const hex = (text: string): string => Buffer.from(text, "utf8").toString("hex");
export const mintedName = (server: string, pair: string): string =>
  `${MCP_PREFIX}${hex(server)}_${hex(pair)}`;

const pairsOf = (server: HeldServer): readonly HeldPair[] =>
  server.type === "stdio" ? server.env : server.headers;

// An MCP server's header value often names its scheme before the credential ("Bearer <token>"):
// the credential alone is what a log or an agent repeats, so it is hidden as a value of its own,
// and so is each whitespace-separated part of any MCP secret that is long enough to be one
// (MIN_HANDED characters, the bound every handed value is held to).
const PART = /\S+/g;

/** The values nothing stored may hold, for what a runner or call was handed. */
export const hiddenValues = (handed: Readonly<Record<string, string>>): string[] => {
  const values = Object.values(handed);
  const parts = Object.entries(handed)
    .filter(([name]) => name.startsWith(MCP_PREFIX))
    .flatMap(([, value]) => [...value.matchAll(PART)].map((match) => match[0]))
    .filter((part) => part.length >= MIN_HANDED);
  return [...new Set([...values, ...parts])];
};

/** The transports `servers` use, each once. */
export const transportsOf = (servers: readonly HeldServer[] | undefined): McpTransport[] =>
  MCP_TRANSPORTS.filter((transport) => (servers ?? []).some((server) => server.type === transport));

/** Every handed name the entries hold. */
export const heldNames = (servers: readonly HeldServer[] | undefined): string[] =>
  (servers ?? []).flatMap((server) => pairsOf(server).map((pair) => pair.value.$handed));

/** The entries with their values from `handed`, or the names it lacks. */
export const resolveServers = (
  servers: readonly HeldServer[],
  handed: Readonly<Record<string, string>>,
): { readonly servers: readonly McpServer[] } | { readonly missing: readonly string[] } => {
  const missing = heldNames(servers).filter((name) => handed[name] === undefined);
  if (missing.length > 0) return { missing };
  const values = (pairs: readonly HeldPair[]) =>
    pairs.map((pair) => ({ name: pair.name, value: handed[pair.value.$handed] ?? "" }));
  return {
    servers: servers.map((server) =>
      server.type === "stdio"
        ? { ...server, env: values(server.env) }
        : { ...server, headers: values(server.headers) },
    ),
  };
};

/** What a refusal for missing values tells the caller to do. */
export const REHAND =
  "Send again with mcp_values: [{ server, name, value }] for every MCP server env and header value given at thread_create.";

const malformed = (field: string, what: string): Refusal =>
  new Refusal("invalid_arguments", `${field} must be ${what}.`, {
    details: { field: field.split("[")[0] ?? field, reason: "mcp_malformed" },
  });

const SERVER_SHAPE =
  '{ type: "stdio", name, command, args?, env? } or { type: "http" | "sse", name, url, headers? }, every env and header a { name, value } of strings';

// A caller's pairs, each value replaced by its minted name and kept in `handed`.
// A secret is hidden whole and by each whitespace-separated piece of MIN_HANDED characters or more
// (hiddenValues), so a value or a piece shorter than that would be stored where it stands. Such a
// value is refused, by the same floor, rather than accepted and left in the clear. A header's
// leading scheme ("Bearer", "Basic") names the kind of credential, not the credential, and is
// exempt when a credential follows it.
// Authentication schemes a header value may lead with (IANA's HTTP Authentication Scheme Registry
// and the common token words), matched without regard to case.
const SCHEMES = new Set([
  "basic",
  "bearer",
  "digest",
  "dpop",
  "hoba",
  "mutual",
  "negotiate",
  "ntlm",
  "privatetoken",
  "scram-sha-1",
  "scram-sha-256",
  "vapid",
  "aws4-hmac-sha256",
  "token",
  "bot",
  "apikey",
  "key",
]);

export const refuseUnmaskable = (
  server: string,
  name: string,
  value: string,
  header: boolean,
): void => {
  if (value === "") return;
  const pieces = [...value.matchAll(PART)].map((match) => match[0]);
  const [first = "", ...rest] = pieces;
  const credentials = header && rest.length > 0 && SCHEMES.has(first.toLowerCase()) ? rest : pieces;
  if (value.length >= MIN_HANDED && credentials.every((piece) => piece.length >= MIN_HANDED))
    return;
  throw new Refusal(
    "invalid_arguments",
    `The value of ${server}/${name} has a part shorter than ${MIN_HANDED} characters, which cannot be hidden on its own wherever it is repeated.`,
    {
      next_action: `Give MCP server env and header values of at least ${MIN_HANDED} characters in every space-separated part.`,
      details: { field: "mcp_servers", reason: "secret_too_short_to_mask", server, name },
    },
  );
};

const holdPairs = (
  value: unknown,
  server: string,
  handed: Record<string, string>,
  header: boolean,
): HeldPair[] | undefined => {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return undefined;
  const held: HeldPair[] = [];
  for (const pair of value) {
    if (!isRecord(pair) || typeof pair["name"] !== "string" || typeof pair["value"] !== "string")
      return undefined;
    refuseUnmaskable(server, pair["name"], pair["value"], header);
    const name = mintedName(server, pair["name"]);
    handed[name] = pair["value"];
    held.push({ name: pair["name"], value: { $handed: name } });
  }
  return held;
};

const holdServer = (server: unknown, handed: Record<string, string>): HeldServer | undefined => {
  if (!isRecord(server) || typeof server["name"] !== "string") return undefined;
  const { name } = server;
  const type = server["type"] ?? "stdio";
  if (type === "stdio") {
    const { command } = server;
    const args = server["args"] ?? [];
    const env = holdPairs(server["env"], name, handed, false);
    if (typeof command !== "string" || env === undefined || !Array.isArray(args)) return undefined;
    if (!args.every((arg): arg is string => typeof arg === "string")) return undefined;
    return { type, name, command, args, env };
  }
  if (type !== "http" && type !== "sse") return undefined;
  const { url } = server;
  const headers = holdPairs(server["headers"], name, handed, true);
  if (typeof url !== "string" || headers === undefined) return undefined;
  return { type, name, url, headers };
};

/**
 * thread_create's `mcp_servers` as the thread holds them, and the values taken out of them. A
 * stdio command must be an absolute path, as ACP requires, and no two servers share a name.
 */
export const holdServers = (
  value: unknown,
): { readonly servers: HeldServer[]; readonly handed: Record<string, string> } => {
  if (!Array.isArray(value)) throw malformed("mcp_servers", `an array of ${SERVER_SHAPE}`);
  const handed: Record<string, string> = {};
  const servers = value.map((server, at) => {
    const held = holdServer(server, handed);
    if (held === undefined) throw malformed(`mcp_servers[${at}]`, SERVER_SHAPE);
    if (held.type === "stdio" && !held.command.startsWith("/"))
      throw malformed(`mcp_servers[${at}].command`, "an absolute path");
    return held;
  });
  const names = servers.map((server) => server.name);
  const twice = names.find((name, at) => names.indexOf(name) !== at);
  if (twice !== undefined)
    throw malformed("mcp_servers", `servers of distinct names (${twice} is twice)`);
  return { servers, handed };
};

/** A value thread_send re-hands, by its server's name and its own. */
export type McpValueName = { readonly server: string; readonly name: string };

/** thread_send's `mcp_values` as handed values, and the names they go under. */
export const holdValues = (
  value: unknown,
): {
  readonly names: { readonly server: string; readonly name: string }[];
  readonly handed: Record<string, string>;
} => {
  const what = "an array of { server, name, value } strings";
  if (!Array.isArray(value)) throw malformed("mcp_values", what);
  const handed: Record<string, string> = {};
  const names = value.map((given, at) => {
    if (
      !isRecord(given) ||
      typeof given["server"] !== "string" ||
      typeof given["name"] !== "string" ||
      typeof given["value"] !== "string"
    )
      throw malformed(`mcp_values[${at}]`, "a { server, name, value } of strings");
    handed[mintedName(given["server"], given["name"])] = given["value"];
    return { server: given["server"], name: given["name"] };
  });
  return { names, handed };
};

/**
 * A call's arguments with every MCP secret taken out, and those secrets under their minted names:
 * what the call is admitted, parsed, fingerprinted and stored with. Arguments without the field
 * are handed back as they are.
 */
export const withoutSecrets = (
  field: "mcp_servers" | "mcp_values",
  json: Json,
): { readonly json: Json; readonly handed: Record<string, string> } => {
  const value = json[field];
  if (value === undefined || value === null) return { json, handed: {} };
  if (field === "mcp_servers") {
    const { servers, handed } = holdServers(value);
    return { json: { ...json, mcp_servers: servers }, handed };
  }
  const { names, handed } = holdValues(value);
  return { json: { ...json, mcp_values: names }, handed };
};

const isHeldPairs = (value: unknown): value is HeldPair[] =>
  Array.isArray(value) &&
  value.every(
    (pair) =>
      isRecord(pair) &&
      typeof pair["name"] === "string" &&
      isRecord(pair["value"]) &&
      typeof pair["value"]["$handed"] === "string" &&
      pair["value"]["$handed"].startsWith(MCP_PREFIX),
  );

/** A record's entries, or undefined for anything that is not entries holding names only. */
export const heldServers = (value: unknown): HeldServer[] | undefined => {
  if (!Array.isArray(value)) return undefined;
  const servers = value.flatMap((server): HeldServer[] => {
    if (!isRecord(server) || typeof server["name"] !== "string") return [];
    const { name, type } = server;
    if (type === "stdio") {
      const { command, args, env } = server;
      if (typeof command !== "string" || !isHeldPairs(env) || !Array.isArray(args)) return [];
      if (!args.every((arg): arg is string => typeof arg === "string")) return [];
      return [{ type, name, command, args, env }];
    }
    const { url, headers } = server;
    if ((type !== "http" && type !== "sse") || typeof url !== "string" || !isHeldPairs(headers))
      return [];
    return [{ type, name, url, headers }];
  });
  return servers.length === value.length ? servers : undefined;
};

/** A send's re-handed names, as holdValues left them. */
export const heldValueNames = (value: unknown): McpValueName[] => {
  if (!Array.isArray(value)) throw new TypeError("mcp_values was not held");
  return value.map((given) => {
    if (
      !isRecord(given) ||
      typeof given["server"] !== "string" ||
      typeof given["name"] !== "string" ||
      "value" in given
    )
      throw new TypeError("mcp_values was not held");
    return { server: given["server"], name: given["name"] };
  });
};

/**
 * A create's servers as held: what ops/define.ts left of `mcp_servers`. Anything else (secrets in
 * place, from a caller that did not come through an op) is a defect, never run.
 */
export const serversOf = (input: { readonly mcp_servers?: unknown }): HeldServer[] => {
  if (input.mcp_servers === undefined) return [];
  const servers = heldServers(input.mcp_servers);
  if (servers === undefined)
    throw new TypeError("mcp_servers reached core with its secrets in place");
  return servers;
};
