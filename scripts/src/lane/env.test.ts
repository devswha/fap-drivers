import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Refusal } from "../core/primitives/result.ts";
import {
  ALLOW_VAR,
  CHALLENGE_MS,
  digestsOf,
  issueChallenge,
  matchChallenge,
  PER_CALLER,
  PER_DEVICE,
  verdictOf,
  WINDOW_MS,
} from "./env.ts";
import { specCommit, versionsOf } from "./versions.ts";

const SECRET = "s3cret-value-0001";
const NOW = Date.parse("2026-12-01T13:00:00Z");
const DIGEST = /[0-9a-f]{64}/;

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const device = async (env: Record<string, string> = {}) => {
  const state = await mkdtemp(join(tmpdir(), "lane-env-"));
  dirs.push(state);
  let now = NOW;
  const deps = () => ({ state, env: { [ALLOW_VAR]: "TOKEN, REGION", ...env }, now });
  return { deps, advance: (ms: number) => (now += ms) };
};

const refusalOf = async (run: () => Promise<unknown>) => {
  try {
    await run();
  } catch (error) {
    if (error instanceof Refusal) return error.body;
    throw error;
  }
  return undefined;
};

test("a challenge, the caller's digests and a match answer names only, no digest", async () => {
  const box = await device({ TOKEN: SECRET, REGION: "eu-west-1" });
  const issued = await issueChallenge(box.deps(), "caller-a", ["TOKEN", "REGION"]);
  const mine = digestsOf({ TOKEN: SECRET, REGION: "us-east-1" }, ["TOKEN", "REGION"], issued.salt);

  const answer = await matchChallenge(box.deps(), issued.challenge, mine);

  expect(answer).toEqual({ matched: ["TOKEN"], mismatched: ["REGION"] });
  expect(JSON.stringify(issued)).not.toMatch(DIGEST);
  expect(JSON.stringify(answer)).not.toMatch(DIGEST);
  expect(JSON.stringify([issued, answer])).not.toContain(SECRET);
  expect(await refusalOf(async () => verdictOf("box", answer))).toMatchObject({
    code: "unsupported",
    details: { reason: "env_mismatch", names: ["REGION"] },
  });
});

test("a name the device does not list is refused before any challenge", async () => {
  const box = await device({ HOME_SECRET: SECRET });
  expect(
    await refusalOf(() => issueChallenge(box.deps(), "caller-a", ["TOKEN", "HOME_SECRET"])),
  ).toEqual({
    code: "scope_denied",
    message: "This machine does not compare HOME_SECRET.",
    details: { reason: "env_not_listed", names: ["HOME_SECRET"] },
  });
});

test("one caller's call past its limit is refused, and the window frees on the clock", async () => {
  const box = await device();
  for (let call = 0; call < PER_CALLER; call += 1)
    await issueChallenge(box.deps(), "caller-a", ["TOKEN"]);
  expect(await refusalOf(() => issueChallenge(box.deps(), "caller-a", ["TOKEN"]))).toMatchObject({
    code: "scope_denied",
    details: { reason: "rate_limited", limit: PER_CALLER },
  });
  expect((await issueChallenge(box.deps(), "caller-b", ["TOKEN"])).challenge).toMatch(
    /^[0-9a-f]{32}$/,
  );
  box.advance(WINDOW_MS + 1);
  expect((await issueChallenge(box.deps(), "caller-a", ["TOKEN"])).challenge).toMatch(
    /^[0-9a-f]{32}$/,
  );
});

test("callers that rename themselves each call still meet the device's limit", async () => {
  const box = await device();
  for (let call = 0; call < PER_DEVICE; call += 1)
    await issueChallenge(box.deps(), `caller-${call}`, ["TOKEN"]);
  expect(await refusalOf(() => issueChallenge(box.deps(), "caller-new", ["TOKEN"]))).toMatchObject({
    details: { reason: "rate_limited", limit: PER_DEVICE },
  });
});

test("a challenge is spent by its match and dead after a minute", async () => {
  const box = await device({ TOKEN: SECRET });
  const first = await issueChallenge(box.deps(), "caller-a", ["TOKEN"]);
  const digests = digestsOf({ TOKEN: SECRET }, ["TOKEN"], first.salt);
  expect(await matchChallenge(box.deps(), first.challenge, digests)).toEqual({
    matched: ["TOKEN"],
    mismatched: [],
  });
  expect(await refusalOf(() => matchChallenge(box.deps(), first.challenge, digests))).toMatchObject(
    {
      details: { reason: "challenge_unknown" },
    },
  );

  const second = await issueChallenge(box.deps(), "caller-a", ["TOKEN"]);
  box.advance(CHALLENGE_MS + 1);
  expect(
    await refusalOf(() =>
      matchChallenge(
        box.deps(),
        second.challenge,
        digestsOf({ TOKEN: SECRET }, ["TOKEN"], second.salt),
      ),
    ),
  ).toMatchObject({ details: { reason: "challenge_unknown" } });
});

test("the spec's commit is read from a bare id or from the fap line, and skew is a prefix mismatch", () => {
  const line = "Generated from sisyphuslabs/fap-drivers@6e35377 scripts/src/ops";
  expect(specCommit(line)).toBe("6e35377");
  expect(specCommit("135b850")).toBe("135b850");
  expect(specCommit("not a commit")).toBeUndefined();

  const head = "135b850a002b79f63455c0b268f5d73c9b0da1f9";
  expect(versionsOf("box", head, "135b850")).toEqual({
    device: "box",
    installed: head,
    spec_ref: "135b850",
    version_skew: false,
  });
  expect(versionsOf("box", head, line).version_skew).toBe(true);
  expect(versionsOf("box", head, undefined)).toMatchObject({
    spec_ref: "unknown",
    version_skew: false,
  });
  expect(versionsOf("box", undefined, "135b850").installed).toBe("unknown");
});

test("concurrent matches spend one challenge once: exactly one answer (QA-HARNESS-1)", async () => {
  const box = await device({ TOKEN: SECRET });
  const issued = await issueChallenge(box.deps(), "caller-a", ["TOKEN"]);
  const digests = digestsOf({ TOKEN: SECRET }, ["TOKEN"], issued.salt);
  const tries = await Promise.allSettled(
    Array.from({ length: 8 }, () => matchChallenge(box.deps(), issued.challenge, digests)),
  );
  expect(tries.filter((each) => each.status === "fulfilled")).toHaveLength(1);
});

test("concurrent challenges are counted one after another against both limits (QA-HARNESS-2)", async () => {
  const one = await device();
  const same = await Promise.allSettled(
    Array.from({ length: 20 }, () => issueChallenge(one.deps(), "caller-a", ["TOKEN"])),
  );
  expect(same.filter((each) => each.status === "fulfilled")).toHaveLength(PER_CALLER);

  const all = await device();
  const renamed = await Promise.allSettled(
    Array.from({ length: PER_DEVICE + 10 }, (_, at) =>
      issueChallenge(all.deps(), `renamed-${at}`, ["TOKEN"]),
    ),
  );
  expect(renamed.filter((each) => each.status === "fulfilled")).toHaveLength(PER_DEVICE);
});

test("a listed name the device does not set never matches, so set and unset look alike (QA-HARNESS-9)", async () => {
  const box = await device();
  const issued = await issueChallenge(box.deps(), "caller-a", ["TOKEN"]);
  expect(await matchChallenge(box.deps(), issued.challenge, { TOKEN: null })).toEqual({
    matched: [],
    mismatched: ["TOKEN"],
  });
});

test("an unreadable install, or an upper-case spec id, is still compared (QA-HARNESS-13)", () => {
  expect(versionsOf("box", "", "135b850")).toMatchObject({
    installed: "unknown",
    version_skew: true,
  });
  expect(versionsOf("box", "1", "135b850")).toMatchObject({
    installed: "unknown",
    version_skew: true,
  });
  expect(versionsOf("box", "135b850a00", "135B850")).toMatchObject({
    spec_ref: "135b850",
    version_skew: false,
  });
});

test("a machine whose state folder does not exist yet still issues a challenge (QA-HARNESS-15)", async () => {
  const parent = await mkdtemp(join(tmpdir(), "lane-env-fresh-"));
  dirs.push(parent);
  const state = join(parent, "never-made");
  const issued = await issueChallenge(
    { state, env: { [ALLOW_VAR]: "TOKEN" }, now: NOW },
    "caller-a",
    ["TOKEN"],
  );
  expect(issued.challenge).toMatch(/^[0-9a-f]{32}$/);
});
