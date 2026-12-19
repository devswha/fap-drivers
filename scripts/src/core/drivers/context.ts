import { resolveServers } from "../env-secrets/mcp-servers.ts";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Env, ThreadContext } from "../../driver-kit/contract.ts";
import { readEntries, type StoredEntry } from "../events/transcript.ts";
import { hasCode } from "../disk/files.ts";
import { readSession, type ThreadRecord } from "../thread-store/store.ts";
import { checkPublication, checkSession } from "../redaction/publication.ts";

const readOptional = async (path: string): Promise<string | undefined> => {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (hasCode(error, "ENOENT")) return undefined;
    throw error;
  }
};

/**
 * Where thread_create keeps the context text its handover returned: the rule of an `index`
 * harness or the parent pointer of a `native` one, which has no handover folder.
 */
export const contextFile = (threadDir: string): string => join(threadDir, "context.txt");

/** The json_schema the thread was created with, parsed from its file; undefined without one. */
export const threadSchema = async (record: ThreadRecord): Promise<unknown> => {
  const schema =
    record.json_schema_path === undefined ? undefined : await readOptional(record.json_schema_path);
  return schema === undefined ? undefined : JSON.parse(schema);
};

// An adopted session's history is in the log once its `replay_complete` is: no later runner
// replays it again.
const replayed = async (threadDir: string): Promise<boolean> =>
  (await readEntries(threadDir)).some((entry) => "v" in entry && entry.kind === "replay_complete");

// The agent has been told `name` once an `info` event of the thread carries it as its title.
// Whether the newest title the agent was told is `name`: a rename back to an earlier name is
// told again.
const titled = async (threadDir: string, name: string): Promise<boolean> => {
  const info = (await readEntries(threadDir)).findLast(
    (entry): entry is Extract<StoredEntry, { readonly v: 2; readonly kind: "info" }> =>
      "v" in entry && entry.kind === "info" && typeof entry["title"] === "string",
  );
  return info?.["title"] === name;
};

/** What a thread's every session open carries beside its cwd, from `handed` for the secrets. */
export const openingOf = (
  record: ThreadRecord,
  handed: Readonly<Record<string, string>>,
): Pick<ThreadContext, "add_dirs" | "mcp" | "system_prompt"> => ({
  add_dirs: record.add_dirs,
  ...(record.mcp_servers === undefined ? {} : { mcp: resolveServers(record.mcp_servers, handed) }),
  ...(record.system_prompt === undefined ? {} : { system_prompt: record.system_prompt }),
});

// Read fresh at every open, so a runner started long after the thread was created hands the
// harness the same context text the first runner did, beside the session ref it has now.
export const threadContext = async (
  threadDir: string,
  record: ThreadRecord,
  setup: {
    readonly binary: string;
    readonly env: Env;
    readonly hide: readonly string[];
    /** The values handed to this process, where a thread's MCP secrets come from. */
    readonly handed: Readonly<Record<string, string>>;
  },
): Promise<ThreadContext> => {
  const json_schema = await threadSchema(record);
  const context = await readOptional(contextFile(threadDir));
  const session = await readSession(threadDir);
  if (session !== undefined) checkSession(session);
  const fields = {
    thread: record.thread,
    binary: setup.binary,
    cwd: record.cwd,
    model: record.model,
    preset: record.permission_preset,
    add_dirs: record.add_dirs,
    extra_args: record.extra_args,
    ...(record.reasoning === undefined ? {} : { reasoning: record.reasoning }),
    ...(json_schema === undefined ? {} : { json_schema }),
    ...(record.json_schema_path === undefined ? {} : { json_schema_path: record.json_schema_path }),
    ...(record.handover_dir === undefined ? {} : { handover_dir: record.handover_dir }),
    ...(context === undefined ? {} : { context }),
    ...(session === undefined ? {} : { session }),
    ...(record.device === undefined ? {} : { device: record.device }),
    ...(record.requests === undefined ? {} : { requests: record.requests }),
    ...(record.config === undefined ? {} : { config: record.config }),
    ...(record.client === undefined ? {} : { client: record.client }),
    ...(record.adopt === true && !(await replayed(threadDir)) ? { adopt: true as const } : {}),
    ...(record.adopt === true ? { adopted: true as const } : {}),
    ...(record.renamed === true && !(await titled(threadDir, record.name))
      ? { title: record.name }
      : {}),
  };
  checkPublication(fields);
  // The secrets join after the publication check: they go to the agent in the session open only.
  return {
    ...fields,
    ...openingOf(record, setup.handed),
    thread_dir: threadDir,
    env: setup.env,
    hide: setup.hide,
  };
};
