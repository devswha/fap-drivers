import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { asText, CorruptStateError, hasCode, isRecord, writeJson } from "../core/disk/files.ts";
import { plainOf } from "./machine-drafts.ts";

// The machines that answered a fleet read before, kept in <state>/fleet/machines.json, so a later
// read keeps them when the roster loses them (fleet-members.ts), and a call that cannot reach one
// can say when it last answered (link/last-seen.ts).

type Known = {
  readonly machine: string;
  readonly last_ok_at: string;
  readonly last_seen_state: string;
};

const membersFile = (stateDir: string): string => join(stateDir, "fleet", "machines.json");

// The file is a JSON array, which readJson (objects only) does not read.
const readArray = async (path: string): Promise<unknown[]> => {
  const text = await Bun.file(path)
    .text()
    .catch((error: unknown) => {
      if (hasCode(error, "ENOENT")) return "[]";
      throw error;
    });
  try {
    const parsed: unknown = JSON.parse(text);
    if (Array.isArray(parsed)) return parsed;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  throw new CorruptStateError(path, "is not a list of machines");
};

export const readKnown = async (stateDir: string): Promise<Known[]> => {
  const rows = await readArray(membersFile(stateDir));
  return rows.flatMap((row): Known[] => {
    const machine = isRecord(row) ? asText(row["machine"]) : undefined;
    if (!isRecord(row) || machine === undefined) return [];
    return [
      {
        machine,
        last_ok_at: asText(row["last_ok_at"]) ?? "",
        last_seen_state: asText(row["last_seen_state"]) ?? "",
      },
    ];
  });
};

/** Notes the machines that answered, so a later read keeps them when the roster loses them. */
export const rememberMembers = async (
  stateDir: string,
  answered: readonly { readonly machine: string; readonly state?: string }[],
  at: string,
): Promise<void> => {
  if (answered.length === 0) return;
  const known = new Map((await readKnown(stateDir)).map((row) => [row.machine, row]));
  for (const { machine, state } of answered) {
    known.set(machine, { machine, last_ok_at: at, last_seen_state: state ?? "answered" });
  }
  await mkdir(join(stateDir, "fleet"), { recursive: true });
  await writeJson(membersFile(stateDir), [...known.values()]);
};

/**
 * When `device` last answered a fleet read, ignoring case and a `.local` suffix in its name;
 * undefined when no read it answered is kept.
 */
export const lastAnswered = async (
  stateDir: string,
  device: string,
): Promise<string | undefined> => {
  const name = plainOf(device);
  const row = (await readKnown(stateDir)).find(
    (each) => plainOf(each.machine) === name && each.last_ok_at !== "",
  );
  return row?.last_ok_at;
};
