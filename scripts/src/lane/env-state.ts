import { createHmac, randomBytes } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { hasCode, isRecord } from "../core/disk/files.ts";
import { exclusively } from "../core/process/writers.ts";
import { dirOf, listed, refuse } from "./env.ts";

// What a caller keeps a passed env check against (ED-24): a token of this machine's current values
// for the listed names, keyed with a secret that never leaves this machine. The same values give
// the same token; a changed value, a changed allow-list or a reset state folder (a new key) give
// another, so a kept pass is checked again. A caller chooses nothing but names on the allow-list,
// and without the key a token cannot be tested against a guess. Asking for it spends no challenge
// and counts toward no guess limit, but is itself bounded per caller so it cannot be polled.

export const STATE_WINDOW_MS = 60_000;
export const STATE_PER_CALLER = 120;
/** Every caller together, so callers that rename themselves still meet a bound. */
export const STATE_PER_DEVICE = 600;
export const TOKEN_LENGTH = 32;

type Deps = {
  readonly state: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly now: number;
};

// The key is made once per state folder, readable only by its owner; a new folder makes a new one.
const keyOf = async (dir: string): Promise<string> => {
  const path = join(dir, "state.key");
  try {
    return (await readFile(path, "utf8")).trim();
  } catch (error) {
    if (!hasCode(error, "ENOENT")) throw error;
  }
  await mkdir(dir, { recursive: true });
  try {
    await writeFile(path, randomBytes(32).toString("hex"), { mode: 0o600, flag: "wx" });
  } catch (error) {
    if (!hasCode(error, "EEXIST")) throw error;
  }
  return (await readFile(path, "utf8")).trim();
};

const callsIn = async (path: string): Promise<Record<string, number[]>> => {
  try {
    const parsed: unknown = JSON.parse(await readFile(path, "utf8"));
    if (!isRecord(parsed)) return {};
    return Object.fromEntries(
      Object.entries(parsed).map(([caller, at]) => [
        caller,
        Array.isArray(at) ? at.filter((each): each is number => typeof each === "number") : [],
      ]),
    );
  } catch (error) {
    if (hasCode(error, "ENOENT") || error instanceof SyntaxError) return {};
    throw error;
  }
};

/** This machine's token for `names`, after the allow-list and the per-caller bound. */
export const envState = async (deps: Deps, caller: string, names: readonly string[]) => {
  const allowed = listed(deps.env);
  const sorted = [...new Set(names)].sort();
  const unlisted = sorted.filter((name) => !allowed.has(name));
  if (sorted.length === 0 || unlisted.length > 0)
    throw refuse(
      "env_not_listed",
      `This machine does not compare ${unlisted.join(", ") || "no names"}.`,
      {
        names: unlisted,
      },
    );
  const dir = dirOf(deps.state);
  const scope = join(deps.state, "admission", "env-state");
  await mkdir(scope, { recursive: true });
  const counted = join(dir, "state-calls.json");
  // Counting and recording one ask is one step under the scope's lease, as for challenges.
  await exclusively(
    scope,
    [deps.state],
    async () => undefined,
    async () => {
      const calls = await callsIn(counted);
      const recent = Object.fromEntries(
        Object.entries(calls)
          .map(
            ([who, at]) => [who, at.filter((each) => deps.now - each < STATE_WINDOW_MS)] as const,
          )
          .filter(([, at]) => at.length > 0),
      );
      const mine = recent[caller] ?? [];
      const all = Object.values(recent).reduce((sum, at) => sum + at.length, 0);
      if (mine.length >= STATE_PER_CALLER || all >= STATE_PER_DEVICE)
        throw refuse(
          "rate_limited",
          "Too many environment state asks on this machine in the last minute.",
          {
            limit: mine.length >= STATE_PER_CALLER ? STATE_PER_CALLER : STATE_PER_DEVICE,
            window_ms: STATE_WINDOW_MS,
          },
        );
      await mkdir(dir, { recursive: true });
      await writeFile(counted, JSON.stringify({ ...recent, [caller]: [...mine, deps.now] }));
    },
  );
  const values = sorted.map((name) => [name, deps.env[name] ?? null]);
  const token = createHmac("sha256", await keyOf(dir))
    .update(JSON.stringify([[...allowed].sort(), values]))
    .digest("hex")
    .slice(0, TOKEN_LENGTH);
  return { state: token };
};
