import { isRecord, type Json } from "../../core/files.ts";

/** An ACP protocol version the wire can speak. */
export type AcpVersion = "v1" | "v2";

/**
 * `served`: the host does the work the capability declares (files, terminals, elicitation, auth).
 * `display`: the host turns what the capability allows into an event.
 */
export type Declared = "served" | "display";

export type CapabilityMap = Readonly<
  Record<
    AcpVersion,
    {
      /** A field of the agent's `AgentCapabilities`, by dotted path, to the FAP capability it decides. */
      readonly agent: Readonly<Record<string, string>>;
      /** A field of the host's `ClientCapabilities`, by dotted path, to how the host meets it. */
      readonly client: Readonly<Record<string, Declared>>;
    }
  >
>;

const V1_AGENT: Readonly<Record<string, string>> = {
  loadSession: "resume",
  "sessionCapabilities.resume": "resume",
  promptCapabilities: "content",
  "promptCapabilities.image": "content.image",
  "promptCapabilities.audio": "content.audio",
  "promptCapabilities.embeddedContext": "content.resource",
  mcpCapabilities: "mcp",
  "mcpCapabilities.http": "mcp.http",
  "mcpCapabilities.sse": "mcp.sse",
  sessionCapabilities: "sessions",
  "sessionCapabilities.list": "sessions.list",
  "sessionCapabilities.delete": "sessions.delete",
  "sessionCapabilities.close": "close",
  "sessionCapabilities.additionalDirectories": "add_dirs",
  "sessionCapabilities.systemPrompt": "system_prompt",
  "sessionCapabilities.systemPrompt.mode": "system_prompt.modes",
  "sessionCapabilities.systemPrompt.mode.override": "system_prompt.override",
  auth: "account",
  "auth.logout": "account.logout",
  "auth.status": "account.status",
  "sessionCapabilities.fork": "fork",
  "sessionCapabilities.options": "models",
  "sessionCapabilities.status": "recover",
  "sessionCapabilities.title": "rename",
};

// What the host declares on v1: the events it draws, and what its peer serves (files, terminals,
// elicitation, terminal sign-in), which the peer declares per thread by its preset.
const V1_CLIENT: Readonly<Record<string, Declared>> = {
  fs: "served",
  "fs.readTextFile": "served",
  "fs.writeTextFile": "served",
  terminal: "served",
  elicitation: "served",
  "elicitation.form": "served",
  "elicitation.url": "served",
  auth: "served",
  "auth.terminal": "served",
  plan: "display",
  session: "display",
  "session.compaction": "display",
  "session.configOptions": "display",
  "session.configOptions.boolean": "display",
  "session.notices": "display",
  subagents: "display",
};

// Display markers ACP has not made stable: declared only when the client that created the thread
// declared them itself (thread_create({ client })), since only it draws what they ask for.
export const V1_ASKED: Readonly<Record<string, Declared>> = {
  "session.cursors": "display",
  "session.promptSuggestions": "display",
  "session.promptSuggestions.audio": "display",
  "session.promptSuggestions.embeddedContext": "display",
  "session.promptSuggestions.image": "display",
};

/** v2's unstable display markers, declared only when the creating client asks for them. */
export const V2_ASKED: Readonly<Record<string, Declared>> = {
  // The parent of the markers below, declared exactly when the creating client asks for one.
  session: "display",
  "session.commands": "display",
  "session.commands.skill": "display",
  "session.promptSuggestions": "display",
  "session.promptSuggestions.audio": "display",
  "session.promptSuggestions.embeddedContext": "display",
  "session.promptSuggestions.image": "display",
};

const ASKED = { v1: V1_ASKED, v2: V2_ASKED } as const;

/**
 * The ACP field -> FAP capability map. The wire reads and declares exactly what is listed here, so
 * an entry lands in the same change as the code that reads or serves it, and
 * `coverage/acp.ts` accepts a `capability` verdict only for a field listed here.
 */
// What the host's peer serves on v2, which has no client file or terminal methods.
const V2_CLIENT: Readonly<Record<string, Declared>> = {
  elicitation: "served",
  "elicitation.form": "served",
  "elicitation.url": "served",
  auth: "served",
  "auth.terminal": "served",
};

const V2_AGENT: Readonly<Record<string, string>> = {
  session: "sessions",
  "session.additionalDirectories": "add_dirs",
  "session.delete": "sessions.delete",
  "session.mcp": "mcp",
  "session.mcp.http": "mcp.http",
  "session.mcp.stdio": "mcp.stdio",
  "session.prompt": "content",
  "session.prompt.audio": "content.audio",
  "session.prompt.embeddedContext": "content.resource",
  "session.prompt.image": "content.image",
  "session.prompt.skill": "content.skill",
  "session.prompt.skill.inline": "content.skill.inline",
  "session.systemPrompt": "system_prompt",
  "session.systemPrompt.mode": "system_prompt.modes",
  "session.systemPrompt.mode.override": "system_prompt.override",
  "session.fork": "fork",
  "session.options": "models",
  "session.status": "recover",
  "session.title": "rename",
  auth: "account",
  "auth.status": "account.status",
};

export const ACP_CAPABILITIES: CapabilityMap = {
  v1: { agent: V1_AGENT, client: { ...V1_CLIENT, ...V1_ASKED } },
  v2: { agent: V2_AGENT, client: { ...V2_CLIENT, ...V2_ASKED } },
};

// A field is present when the agent's answer holds it, as `true` or an object (ACP marks most
// capabilities by an object, some by a boolean).
const at = (value: unknown, path: string): unknown =>
  path
    .split(".")
    .reduce<unknown>((inner, name) => (isRecord(inner) ? inner[name] : undefined), value);

const present = (value: unknown): boolean => value === true || isRecord(value);

/** The FAP capabilities an agent's `agentCapabilities` grant, by the names of the map. */
export const readAgent = (
  version: AcpVersion,
  agent: unknown,
): Readonly<Record<string, boolean>> => {
  const granted: Record<string, boolean> = {};
  for (const [path, name] of Object.entries(ACP_CAPABILITIES[version].agent)) {
    granted[name] = (granted[name] ?? false) || present(at(agent, path));
  }
  return granted;
};

const merged = (into: Json, from: Json): Json =>
  Object.fromEntries(
    [...new Set([...Object.keys(into), ...Object.keys(from)])].map((key) => {
      const [left, right] = [into[key], from[key]];
      return [key, isRecord(left) && isRecord(right) ? merged(left, right) : (right ?? left)];
    }),
  );

/**
 * The `clientCapabilities` the host declares: each `display` field of the map, as ACP marks it
 * (an asked marker only where `asked`, the creating client's own capabilities, holds it), merged
 * with `served`, what the host's peer serves this thread (wire/acp/peer.ts), and that client's
 * `_meta` kept at every path declared.
 */
export const declareClient = (version: AcpVersion, served: Json = {}, asked?: Json): Json => {
  const declared: Record<string, unknown> = {};
  const client = ACP_CAPABILITIES[version].client;
  const markers: Readonly<Record<string, unknown>> = ASKED[version];
  const shown = Object.keys(client).filter(
    (field) => client[field] === "display" && (!(field in markers) || present(at(asked, field))),
  );
  for (const path of shown) {
    const names = path.split(".");
    let into = declared;
    for (const name of names) {
      const next = into[name];
      const object: Record<string, unknown> = isRecord(next) ? { ...next } : {};
      into[name] = object;
      into = object;
    }
  }
  const declaring = merged(declared, served);
  const withMeta = (into: Json, from: unknown): Json => {
    if (!isRecord(from)) return into;
    return Object.fromEntries([
      ...Object.entries(into).map(([name, inner]) => [
        name,
        isRecord(inner) ? withMeta(inner, from[name]) : inner,
      ]),
      ...(isRecord(from["_meta"]) ? [["_meta", from["_meta"]]] : []),
    ]);
  };
  return withMeta(declaring, asked);
};
