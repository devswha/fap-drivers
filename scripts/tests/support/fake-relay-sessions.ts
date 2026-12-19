import { existsSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isRecord, type Json } from "../../src/core/disk/files.ts";
import { listOf } from "./fake-relay-wire.ts";

// The sessions the fake relay holds, one `fake-relay-<id>.json` each in its folder: the names
// tests read as the sessions the relay holds.

export type Session = {
  readonly device: string;
  readonly running: number;
  readonly held: boolean;
  readonly interrupted: boolean;
  readonly items: readonly Json[];
  readonly pending: readonly Json[];
  readonly lag: number;
};

export const sessionStore = (dir: string) => {
  const sessionFile = (thread: string): string => join(dir, `fake-relay-${thread}.json`);
  const load = (thread: string): Session | undefined => {
    if (!existsSync(sessionFile(thread))) return undefined;
    const json: unknown = JSON.parse(readFileSync(sessionFile(thread), "utf8"));
    if (!isRecord(json)) return undefined;
    return {
      device: typeof json["device"] === "string" ? json["device"] : "",
      running: typeof json["running"] === "number" ? json["running"] : 0,
      held: json["held"] === true,
      interrupted: json["interrupted"] === true,
      items: listOf(json["items"]),
      pending: listOf(json["pending"]),
      lag: typeof json["lag"] === "number" ? json["lag"] : 0,
    };
  };
  // Written whole and then renamed into place: a listing in the runner saves on every poll, and a
  // reader must never see a session file cut short.
  const save = (thread: string, session: Session): void => {
    const file = sessionFile(thread);
    const draft = `${file}.${process.pid}.tmp`;
    writeFileSync(draft, JSON.stringify(session));
    renameSync(draft, file);
  };
  const threads = (): string[] =>
    readdirSync(dir).flatMap((name) => /^fake-relay-([0-9a-f-]{36})\.json$/.exec(name)?.[1] ?? []);
  return { load, save, threads };
};
