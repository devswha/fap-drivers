import { randomBytes } from "node:crypto";
import { appendFile, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { hasCode, isRecord } from "../core/disk/files.ts";
import { Refusal } from "../core/primitives/result.ts";
import { exclusively } from "../core/process/writers.ts";
import { hostSetting } from "../core/primitives/host-names.ts";

// An environment value is compared across machines without any digest of the device's value ever
// leaving it. The device answers a challenge (a salt it picks, good for one match and a minute),
// the caller sends the salted digest of its own value per name, and the device answers only which
// names matched. Each match costs a challenge, and challenges are limited per caller and per
// device, so guessing a value through the answer is slow; only names the device's owner listed in
// FAP_DRIVERS_ENV_CHECK_NAMES may be asked at all.

export const ALLOW_VAR = "FAP_DRIVERS_ENV_CHECK_NAMES";
export const CHALLENGE_MS = 60_000;
export const WINDOW_MS = 3_600_000;
export const PER_CALLER = 5;
export const PER_DEVICE = 30;

export type Digests = Readonly<Record<string, string | null>>;

/** The salted digest of each name's value in `env`, null for a name `env` lacks. */
export const digestsOf = (
  env: Readonly<Record<string, string | undefined>>,
  names: readonly string[],
  salt: string,
): Digests =>
  Object.fromEntries(
    names.map((name) => {
      const value = env[name];
      const digest =
        value === undefined
          ? null
          : new Bun.CryptoHasher("sha256").update(`${salt}\0${name}\0${value}`).digest("hex");
      return [name, digest];
    }),
  );

export const listed = (env: Readonly<Record<string, string | undefined>>): Set<string> =>
  new Set(
    (hostSetting(env, ALLOW_VAR) ?? "")
      .split(",")
      .map((name) => name.trim())
      .filter((name) => name !== ""),
  );

export const dirOf = (state: string) => join(state, "lane", "env-check");

const rowsSince = async (path: string, from: number) => {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if (hasCode(error, "ENOENT")) return [];
    throw error;
  }
  return text.split("\n").flatMap((line) => {
    try {
      const row: unknown = JSON.parse(line);
      return isRecord(row) && typeof row["at"] === "number" && row["at"] >= from ? [row] : [];
    } catch (error) {
      if (error instanceof SyntaxError) return [];
      throw error;
    }
  });
};

export const refuse = (reason: string, message: string, extra: Record<string, unknown>) =>
  new Refusal("scope_denied", message, { details: { reason, ...extra } });

/**
 * Issues a challenge for `names` to `caller`, after the allow-list and the rate limits. The
 * limits count challenges in the last hour: PER_CALLER for one caller id, PER_DEVICE for every
 * caller together (a caller that names itself differently each time still meets that one).
 */
export const issueChallenge = async (
  deps: {
    readonly state: string;
    readonly env: Readonly<Record<string, string | undefined>>;
    readonly now: number;
  },
  caller: string,
  names: readonly string[],
) => {
  const allowed = listed(deps.env);
  const unlisted = names.filter((name) => !allowed.has(name));
  if (names.length === 0 || unlisted.length > 0)
    throw refuse(
      "env_not_listed",
      `This machine does not compare ${unlisted.join(", ") || "no names"}.`,
      {
        names: unlisted,
      },
    );
  const dir = dirOf(deps.state);
  const issued = join(dir, "issued.jsonl");
  // Counting and recording one challenge is one step under the scope's lease, so concurrent
  // callers are counted one after another and never all pass the same count.
  const scope = join(deps.state, "admission", "env-check");
  // The ledger lives in the scope folder, so a machine that never kept state makes it first.
  await mkdir(scope, { recursive: true });
  await exclusively(
    scope,
    [deps.state],
    async () => undefined,
    async () => {
      const rows = await rowsSince(issued, deps.now - WINDOW_MS);
      const mine = rows.filter((row) => row["caller"] === caller).length;
      if (mine >= PER_CALLER || rows.length >= PER_DEVICE)
        throw refuse(
          "rate_limited",
          "Too many environment checks on this machine in the last hour.",
          {
            limit: mine >= PER_CALLER ? PER_CALLER : PER_DEVICE,
            window_ms: WINDOW_MS,
          },
        );
      await mkdir(join(dir, "open"), { recursive: true });
      await appendFile(issued, `${JSON.stringify({ at: deps.now, caller })}\n`);
    },
  );
  const challenge = randomBytes(16).toString("hex");
  const salt = randomBytes(16).toString("hex");
  const open = { salt, names: [...names].sort(), expires: deps.now + CHALLENGE_MS };
  await writeFile(join(dir, "open", `${challenge}.json`), JSON.stringify(open));
  return { challenge, salt };
};

// The challenge is spent by renaming it to a name only this call knows, before it is read: of
// any number of concurrent matches exactly one rename succeeds, and the rest find nothing.
const takeChallenge = async (state: string, challenge: string) => {
  if (!/^[0-9a-f]{32}$/.test(challenge)) return undefined;
  const open = join(dirOf(state), "open", `${challenge}.json`);
  const spent = `${open}.${randomBytes(8).toString("hex")}.spent`;
  try {
    await rename(open, spent);
  } catch (error) {
    if (hasCode(error, "ENOENT")) return undefined;
    throw error;
  }
  try {
    const parsed: unknown = JSON.parse(await readFile(spent, "utf8"));
    return isRecord(parsed) ? parsed : undefined;
  } finally {
    await rm(spent, { force: true });
  }
};

/**
 * Compares the caller's digests with this machine's own values under the challenge's salt, once:
 * the challenge is spent whatever the outcome. Answers names only.
 */
export const matchChallenge = async (
  deps: {
    readonly state: string;
    readonly env: Readonly<Record<string, string | undefined>>;
    readonly now: number;
  },
  challenge: string,
  theirs: Digests,
) => {
  const open = await takeChallenge(deps.state, challenge);
  const salt = open?.["salt"];
  const names = open?.["names"];
  const expires = open?.["expires"];
  if (
    typeof salt !== "string" ||
    !Array.isArray(names) ||
    typeof expires !== "number" ||
    expires < deps.now
  )
    throw new Refusal("invalid_arguments", "The challenge is unknown, spent or expired.", {
      next_action: "Ask for a new challenge.",
      details: { reason: "challenge_unknown" },
    });
  const asked = names.filter((name): name is string => typeof name === "string");
  const mine = digestsOf(deps.env, asked, salt);
  // A name this machine does not set never matches, so the answer does not tell set from unset.
  const matched = asked.filter((name) => mine[name] !== null && theirs[name] === mine[name]);
  return { matched, mismatched: asked.filter((name) => !matched.includes(name)) };
};

/** The caller's verdict: the names when all matched, else `env_mismatch` naming the others. */
export const verdictOf = (
  device: string,
  answer: { readonly matched: readonly string[]; readonly mismatched: readonly string[] },
) => {
  if (answer.mismatched.length > 0)
    throw new Refusal(
      "unsupported",
      `${device} holds other values than this caller for ${answer.mismatched.join(", ")}.`,
      {
        next_action:
          "Set the same values on both machines, or hand them over in connect({ env }) for the calls that need them.",
        details: { reason: "env_mismatch", device, names: [...answer.mismatched] },
      },
    );
  return { device, matched: [...answer.matched] };
};
