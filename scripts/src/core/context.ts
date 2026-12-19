import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Env, ThreadContext } from "../driver/contract.ts";
import { hasCode } from "./files.ts";
import { readSession, type ThreadRecord } from "./store.ts";
import { checkPublication, checkSession } from "./publication.ts";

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

// Read fresh at every open, so a runner started long after the thread was created hands the
// harness the same context text the first runner did, beside the session ref it has now.
export const threadContext = async (
  threadDir: string,
  record: ThreadRecord,
  setup: { readonly binary: string; readonly env: Env },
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
  };
  checkPublication(fields);
  return { ...fields, env: setup.env };
};
