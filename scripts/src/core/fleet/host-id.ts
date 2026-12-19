import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Settings } from "../env-secrets/env.ts";
import { asText, CorruptStateError, createExclusive, readJson } from "../disk/files.ts";

// A machine's name in node ids is its short host name, which a rename or a longer route can
// change under it. The host id is different on purpose: made once, kept in the state folder and
// never derived from a name or a route, so a caller can tell a machine it has spoken with before
// from one that merely answers to the same name now. Node ids, pointers and lineage never hold
// it; only `hello` reports it and only the caller's link record keeps it.

const HOST_FILE = "host.json";

/**
 * This host's id: `<state folder>/host.json`, created on first use. Two first callers racing on
 * an empty folder both answer the one id the exclusive create let win, because a loser reads
 * back the file the winner already left complete.
 */
export const hostId = async (settings: Settings): Promise<string> => {
  const path = join(settings.stateDir, HOST_FILE);
  for (;;) {
    const json = await readJson(path);
    const known = json === undefined ? undefined : asText(json["host_id"]);
    if (json !== undefined && known === undefined) {
      throw new CorruptStateError(path, "holds no host id");
    }
    if (known !== undefined) return known;
    await mkdir(dirname(path), { recursive: true });
    const made = { host_id: crypto.randomUUID() };
    if (await createExclusive(path, made)) return made.host_id;
    // Another first caller won the create; the next read returns what it wrote.
  }
};
