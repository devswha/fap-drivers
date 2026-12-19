import { handedEnv, refuseEnv, type Settings } from "../env-secrets/env.ts";
import { isLive, readLock } from "../process/lock.ts";
import {
  REHAND,
  refuseUnmaskable,
  type HeldServer,
  type McpValueName,
} from "../env-secrets/mcp-servers.ts";
import { Refusal } from "../primitives/result.ts";
import { threadPath, type ThreadRecord } from "../thread-store/store.ts";

// A send to a thread with MCP servers either hands their values again (thread_send({ mcp_values }))
// or reaches a runner that holds them; otherwise it is refused before anything is queued, since a
// runner started without them could not open the session. Only names the thread holds are taken.

const pairsOf = (server: HeldServer) => (server.type === "stdio" ? server.env : server.headers);

const labelled = (servers: readonly HeldServer[]) =>
  servers.flatMap((server) =>
    pairsOf(server).map((pair) => ({
      label: `${server.name}/${pair.name}`,
      server: server.name,
      name: pair.name,
      header: server.type !== "stdio",
      handed: pair.value.$handed,
    })),
  );

export const requireMcpValues = async (
  settings: Settings,
  record: Pick<ThreadRecord, "thread" | "mcp_servers">,
  given: readonly McpValueName[] | undefined,
): Promise<void> => {
  const pairs = labelled(record.mcp_servers ?? []);
  const unknown = (given ?? []).find(
    (value) => !pairs.some((pair) => pair.label === `${value.server}/${value.name}`),
  );
  if (unknown !== undefined)
    throw new Refusal(
      "invalid_arguments",
      `Thread ${record.thread} has no MCP server ${unknown.server} with a value named ${unknown.name}.`,
      { details: { field: "mcp_values", reason: "mcp_value_unknown" } },
    );
  const handed = handedEnv(settings);
  // A re-handed value is held to the same floor as one given at create (refuseUnmaskable).
  for (const value of given ?? []) {
    const pair = pairs.find((each) => each.label === `${value.server}/${value.name}`);
    const text = pair === undefined ? undefined : handed[pair.handed];
    if (pair !== undefined && text !== undefined)
      refuseUnmaskable(pair.server, pair.name, text, pair.header);
  }
  const missing = pairs.filter((pair) => handed[pair.handed] === undefined);
  if (missing.length === 0) return;
  const lock = await readLock(threadPath(settings.stateDir, record.thread));
  const held = lock?.env?.hashes ?? {};
  if (
    lock !== undefined &&
    (await isLive(lock)) &&
    missing.every((pair) => Object.hasOwn(held, pair.handed))
  )
    return;
  throw refuseEnv(
    "env_not_applied",
    missing.map((pair) => pair.label),
    "No runner of this thread holds these MCP server values, and a session cannot open without them",
    REHAND,
  );
};
