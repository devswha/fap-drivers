import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Reach } from "./reach.ts";

/** A relay device as `omo remote devices --json` lists it. */
export type RelayRow = {
  readonly id: string;
  readonly name: string;
  readonly online: boolean;
  readonly self?: boolean;
  readonly kind?: string;
};

export type Side = "near" | "far";

export type RelayList = {
  /** A PATH that finds the stand-in relay CLI before anything else. */
  readonly PATH: string;
  /** What the caller's relay lists. */
  readonly near: (rows: readonly RelayRow[]) => void;
  /** What the other machine's relay lists; undefined: it cannot read the relay, as a far home cannot. */
  readonly far: (rows: readonly RelayRow[] | undefined) => void;
  /** How many times each side read its relay list. */
  readonly reads: (side: Side) => number;
  /** The file the nth read on a side leaves behind, for a test to wait on. */
  readonly readFile: (side: Side, n: number) => string;
};

/**
 * The relay CLI's `remote devices --json` for the caller and, under the far home, for the other
 * machine (a reached command keeps the caller's PATH): each home lists its own rows, and every
 * read leaves a numbered file in `dir`.
 */
export const relayList = (reach: Reach, dir: string): RelayList => {
  mkdirSync(dir, { recursive: true });
  const listing = (side: Side): string => join(dir, `${side}.json`);
  const PATH = reach.program(
    "omo",
    [
      `[ "$1 $2" = "remote devices" ] || exit 1`,
      `side=near; [ "$HOME" = '${reach.far}' ] && side=far`,
      `n=$(( $(ls '${dir}' | grep -c "^$side-read-") + 1 ))`,
      `: > '${dir}'/"$side-read-$n"`,
      `[ -f '${dir}'/"$side.json" ] || { echo 'not signed in' >&2; exit 1; }`,
      `cat '${dir}'/"$side.json"`,
    ].join("\n"),
  );
  return {
    PATH,
    near: (rows) => {
      writeFileSync(listing("near"), JSON.stringify(rows));
    },
    far: (rows) => {
      if (rows === undefined) rmSync(listing("far"), { force: true });
      else writeFileSync(listing("far"), JSON.stringify(rows));
    },
    reads: (side) => readdirSync(dir).filter((name) => name.startsWith(`${side}-read-`)).length,
    readFile: (side, n) => join(dir, `${side}-read-${n}`),
  };
};
