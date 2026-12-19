import { mkdir, readdir } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import {
  asText,
  CorruptStateError,
  createExclusive,
  hasCode,
  readJson,
  type Json,
} from "../disk/files.ts";
import { legacyOrigin, nodeId, rooted, storedOrigin, type Origin } from "../thread-store/origin.ts";
import { readRecord } from "../thread-store/store.ts";

// A thread that runs under another id (an omo session, a thread kept by the caller's thread
// tools, a thread on another machine) leaves an alias behind: that id, the thread's canonical
// node id and its origin. A child created inside that session names the session as its creator,
// and the alias leads from there to the thread and its chain, even after the thread is closed
// and its pointer is gone. Aliases are written once and never removed.

export type Alias = {
  readonly node: string;
  readonly origin: Origin;
  readonly recorded_at: string;
};

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

const lineageDir = (stateDir: string): string => join(stateDir, "lineage");

/** Writes the alias for `id` unless one exists already: the first record of an id stands. */
export const recordAlias = async (
  stateDir: string,
  id: string,
  alias: Omit<Alias, "recorded_at">,
): Promise<void> => {
  if (!SAFE_ID.test(id)) return;
  await mkdir(lineageDir(stateDir), { recursive: true });
  await createExclusive(join(lineageDir(stateDir), `${id}.json`), {
    ...alias,
    recorded_at: new Date().toISOString(),
  });
};

/** Every alias of the state folder, by the id it stands for; one that cannot be read is named in `errors`. */
export const loadAliases = async (
  stateDir: string,
  errors: string[],
): Promise<Record<string, Alias>> => {
  let names: string[];
  try {
    names = await readdir(lineageDir(stateDir));
  } catch (error) {
    if (hasCode(error, "ENOENT")) return {};
    throw error;
  }
  const aliases: Record<string, Alias> = {};
  for (const name of names.filter((each) => each.endsWith(".json"))) {
    const path = join(lineageDir(stateDir), name);
    let json: Json | undefined;
    let origin: Origin | undefined;
    try {
      json = await readJson(path);
      origin = storedOrigin(json?.["origin"], path);
    } catch (error) {
      if (!(error instanceof CorruptStateError)) throw error;
      errors.push(error.message);
      continue;
    }
    const node = asText(json?.["node"]);
    if (node === undefined || origin === undefined) continue;
    aliases[name.slice(0, -5)] = {
      node,
      origin,
      recorded_at: asText(json?.["recorded_at"]) ?? origin.recorded_at,
    };
  }
  return aliases;
};

/** The alias of a local thread's harness session, once the runner has learned its id. */
export const recordSessionAlias = async (
  threadDir: string,
  session: string,
  machine: string,
): Promise<void> => {
  const thread = basename(threadDir);
  if (session === thread) return;
  const record = await readRecord(threadDir);
  if (record === undefined) return;
  const node = nodeId(machine, thread);
  const origin = rooted(record.origin ?? legacyOrigin(record, machine), node);
  await recordAlias(dirname(dirname(threadDir)), session, { node, origin });
};
