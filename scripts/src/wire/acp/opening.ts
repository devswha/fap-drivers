import { realpath } from "node:fs/promises";
import type { Json } from "../../core/disk/files.ts";
import { REHAND, type McpServer } from "../../core/env-secrets/mcp-servers.ts";
import type { ThreadContext } from "../../driver-kit/contract.ts";
import { StartRefused } from "../../driver-kit/specs.ts";
import type { AcpVersion } from "./capabilities.ts";
import { rootSetOf } from "./roots.ts";

// What every session open carries beside its session id (`session/new`, `session/load`,
// `session/resume`, `session/fork`): the cwd, the thread's MCP servers, and, when the thread has
// them, its additional directories and its system prompt. The directories are the thread's root
// set less its cwd, resolved as fs and terminal requests resolve them (roots.ts), so the agent is
// told exactly the folders the host serves it. thread_create refused whatever the agent did not
// advertise; an agent that stopped advertising it since is refused here, never sent less.

const server = (version: AcpVersion, entry: McpServer): Json =>
  entry.type === "stdio"
    ? {
        ...(version === "v2" ? { type: "stdio" } : {}),
        name: entry.name,
        command: entry.command,
        args: [...entry.args],
        env: entry.env.map((pair) => ({ ...pair })),
      }
    : {
        type: entry.type,
        name: entry.name,
        url: entry.url,
        headers: entry.headers.map((pair) => ({ ...pair })),
      };

/** The thread's MCP servers in `version`'s shape; refused when this process was not handed one. */
const mcpServers = (version: AcpVersion, thread: ThreadContext): Json[] => {
  const mcp = thread.mcp;
  if (mcp === undefined) return [];
  if ("missing" in mcp)
    throw new StartRefused(
      "env_not_applied",
      `this runner was not handed the MCP server values ${mcp.missing.join(", ")}`,
      REHAND,
    );
  return mcp.servers.map((entry) => server(version, entry));
};

const additional = async (thread: ThreadContext): Promise<string[]> => {
  if (thread.add_dirs.length === 0) return [];
  const cwd = await realpath(thread.cwd).catch(() => thread.cwd);
  return (await rootSetOf(thread.cwd, thread.add_dirs)).filter((dir) => dir !== cwd);
};

/** The fields of a session open, without the session id. */
export const openingParams = async (thread: ThreadContext, version: AcpVersion): Promise<Json> => {
  const dirs = await additional(thread);
  const prompt = thread.system_prompt;
  return {
    cwd: thread.cwd,
    mcpServers: mcpServers(version, thread),
    ...(dirs.length === 0 ? {} : { additionalDirectories: dirs }),
    ...(prompt === undefined
      ? {}
      : { systemPrompt: { mode: prompt.mode, content: [{ type: "text", text: prompt.text }] } }),
  };
};

const unadvertised = (
  thread: ThreadContext,
  granted: Readonly<Record<string, boolean>>,
  version: AcpVersion,
): string | undefined => {
  const servers = thread.mcp !== undefined && "servers" in thread.mcp ? thread.mcp.servers : [];
  for (const entry of servers) {
    const name =
      entry.type === "stdio" ? (version === "v2" ? "mcp.stdio" : undefined) : `mcp.${entry.type}`;
    if (name !== undefined && granted[name] !== true) return `${entry.type} MCP servers`;
  }
  if (thread.add_dirs.length > 0 && granted["add_dirs"] !== true) return "additional directories";
  const prompt = thread.system_prompt;
  if (prompt !== undefined && granted["system_prompt"] !== true) return "a system prompt";
  if (prompt?.mode === "override" && granted["system_prompt.override"] !== true)
    return "a system prompt in override mode";
  return undefined;
};

/** A session open's fields, refused when the agent no longer advertises one the thread holds. */
export const checkedOpening = async (
  thread: ThreadContext,
  granted: Readonly<Record<string, boolean>>,
  version: AcpVersion,
): Promise<Json> => {
  const lacks = unadvertised(thread, granted, version);
  if (lacks !== undefined)
    throw new StartRefused(
      "unsupported",
      `the agent no longer advertises ${lacks}, which this thread was created with`,
      "Create a new thread without it, or with an agent that advertises it.",
    );
  return openingParams(thread, version);
};
