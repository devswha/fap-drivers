import { s } from "../../vendor/surface/index.ts";
import type { CheckSpec } from "../core/checks/check-spec.ts";
import type { McpServerInput, McpValueInput } from "../core/env-secrets/mcp-servers.ts";
import type { SystemPrompt } from "../core/content/system-prompt.ts";
import type { Origin } from "../core/thread-store/origin.ts";
import type { CreatingClient } from "../driver-kit/contract.ts";
import type { Parent } from "../handover/context.ts";
import type { Memory } from "../handover/memory.ts";
import type { Handover } from "../handover/skills.ts";

// The fields only thread_create takes that carry a shape of their own: what is handed over, who
// creates the thread, and what the runner checks after every turn.

const strings = s.array(s.string());

export const handover = s.json<Handover>({
  anyOf: [
    s.enum(["all", "none"]).json,
    {
      type: "object",
      properties: { include: strings.json, exclude: strings.json, roots: strings.json },
    },
  ],
  description: "The skills handed over. Default: all.",
});
export const memory = s.json<Memory>({
  anyOf: [
    s.enum(["auto"]).json,
    { type: "object", properties: { dirs: { ...strings.json, default: [] } } },
  ],
  description: "The memory folders named. Default: auto.",
});
export const parent = s.json<Parent | "auto" | "none">({
  anyOf: [
    s.enum(["auto", "none"]).json,
    {
      type: "object",
      properties: {
        thread: s.string({ description: "The parent session's id." }).json,
        session_file: s.string().json,
        origin: s.string({ description: "The machine the parent runs on." }).json,
      },
      required: ["thread"],
    },
  ],
  description: "The session the child reads. Default: auto, the calling one.",
});
// Typed as what thread_create makes of it: it reads an origin with parseOrigin (core/thread-store/origin.ts).
export const origin = s.json<Origin>({ type: "object", description: "Who creates the thread." });
export const json_schema = s.record(s.unknown(), { description: "What each answer satisfies." });
export const writes = s.array(s.string(), {
  description: "PR refs, branches or files no other live thread may write.",
});
// An open object, like a handover's: a name a check does not declare is dropped.
export const checks = s.json<readonly CheckSpec[]>({
  type: "array",
  items: {
    type: "object",
    properties: {
      id: s.string({ description: "Unique among the thread's checks." }).json,
      command: s.string({ description: "Run with /bin/sh -c." }).json,
      cwd: s.string({ description: "Against the thread's cwd. Default: it." }).json,
      inputs: s.array(s.string(), { description: "Files, folders or globs hashed before." }).json,
      artifacts: s.array(s.string(), { description: "Files, folders or globs hashed after." }).json,
      timeout_ms: s.integer({ description: "Default 600000, at most 3600000." }).json,
    },
    required: ["id", "command"],
  },
  description: "Commands the runner runs after every turn; receipts in turn.checks.",
});
export const sender = s.string({
  description: "Who sends: the message reaches the harness as [sender] message.",
});
export const session = s.string({
  description:
    "One of the agent's own sessions, continued as this thread; its history is replayed.",
});
export const client = s.json<CreatingClient>({
  type: "object",
  properties: {
    name: s.string().json,
    version: s.string().json,
    capabilities: s.record(s.unknown(), { description: "As ACP marks them, _meta kept." }).json,
  },
  description: "The client creating the thread: what it can draw is declared to the agent.",
});

// Typed as a caller gives them. Each value is taken out before parsing (ops/define.ts), so what is
// parsed holds { $handed } in its place, which the schema also takes and core reads back as held.
const pairs = (what: string) => ({
  type: "array",
  items: {
    type: "object",
    properties: { name: s.string().json, value: { anyOf: [s.string().json, { type: "object" }] } },
    required: ["name", "value"],
  },
  description: `${what}: each value is kept as a handed value, never stored, and masked.`,
});
// One object for every transport: the parser takes the first object shape of an anyOf, and
// core/env-secrets/mcp-servers.ts already refuses an entry missing what its transport needs.
export const mcp_servers = s.json<readonly McpServerInput[]>({
  type: "array",
  items: {
    type: "object",
    properties: {
      type: s.enum(["stdio", "http", "sse"], { description: "Default: stdio." }).json,
      name: s.string().json,
      command: s.string({ description: "stdio: an absolute path." }).json,
      args: strings.json,
      env: pairs("stdio: its environment"),
      url: s.string({ description: "http and sse." }).json,
      headers: pairs("http and sse: its headers"),
    },
    required: ["name"],
  },
  description:
    "MCP servers the agent connects to, each on a transport the agent advertises; sent at every session open.",
});
export const system_prompt = s.json<SystemPrompt>({
  anyOf: [
    s.string().json,
    {
      type: "object",
      properties: { text: s.string().json, mode: s.enum(["append", "override"]).json },
      required: ["text"],
    },
  ],
  description:
    "Instructions the agent combines with its own: append (the default) or override, as it advertises.",
});
// Typed as a caller gives them; each value is taken out before parsing (ops/define.ts).
export const mcp_values = s.json<readonly McpValueInput[]>({
  type: "array",
  items: {
    type: "object",
    properties: { server: s.string().json, name: s.string().json, value: s.string().json },
    required: ["server", "name"],
  },
  description:
    "The MCP server env and header values given at thread_create, for a runner this send starts.",
});
