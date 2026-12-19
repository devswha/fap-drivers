import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clientOf } from "../src/connect.ts";
import { resolveSettings } from "../src/core/env-secrets/env.ts";
import { ThreadId } from "../src/core/primitives/ids.ts";
import { readSession, threadPath } from "../src/core/thread-store/store.ts";
import type { Result } from "../src/core/primitives/result.ts";
import { grantFile, readGrant } from "../src/drivers/t3code/auth.ts";
import { latest } from "../src/drivers/t3code/client.ts";
import { connect, findServer } from "../src/drivers/t3code/connect.ts";
import { openSession, Unauthorized } from "../src/drivers/t3code/mcp.ts";
import { systemSeams } from "../src/drivers/t3code/seams.ts";
import { FAKE_T3_CLI, serveT3, type Served } from "./support/fake-t3-run.ts";

// Every thread call on t3code/mcp through the SDK, against the T3 Code stand-in: what each call
// asks reaches the T3 thread, as the stand-in records it.

const WAIT_MS = 60_000;
let base: string;
let served: Served | undefined;

beforeEach(() => {
  base = mkdtempSync(join(realpathSync(tmpdir()), "t3code-ops-"));
});

afterEach(async () => {
  await served?.stop();
  served = undefined;
  rmSync(base, { recursive: true, force: true });
});

const ok = <T>(result: Result<T>): T => {
  if (result.kind !== "ok")
    throw new Error(
      `${result.error.code}: ${result.error.message} ${JSON.stringify(result.error.details ?? {})}`,
    );
  return result;
};

test("create, read, follow-up, set_model, set_reasoning, rename, fork and close each reach the T3 thread", async () => {
  served = await serveT3(base);
  const stateDir = join(base, "state");
  for (const dir of ["skills", "memory"]) mkdirSync(join(base, dir), { recursive: true });
  const env = {
    ...process.env,
    ...served.env,
    FAP_DRIVERS_STATE: stateDir,
    FAP_DRIVERS_WORKSPACE: base,
    FAP_DRIVERS_SKILL_ROOTS: join(base, "skills"),
    FAP_DRIVERS_MEMORY_ROOT: join(base, "memory"),
  };
  const client = clientOf({
    ...resolveSettings({ env, handed_env: {}, home: base, bins: { t3code: FAKE_T3_CLI } }),
    env_given: false,
  });
  const said = async (thread: string): Promise<string> =>
    ok(await client.thread_read({ thread, wait_ms: WAIT_MS })).turn?.response ?? "";

  const made = ok(
    await client.thread_create({
      harness: "t3code",
      prompt: "ping",
      name: "fap t3code ops",
      cwd: base,
    }),
  );
  const thread = made.thread.thread;
  expect(await said(thread)).toBe("echo: ping");
  const t3Thread = (await readSession(threadPath(stateDir, ThreadId(thread))))?.id ?? "";
  const { session } = await connect(systemSeams, { t3: FAKE_T3_CLI, env, home: base, stateDir });
  expect((await latest(session, t3Thread)).title).toBe("fap t3code ops");
  ok(await client.thread_send({ thread, message: "again", delivery: "follow_up" }));
  expect(await said(thread)).toBe("echo: again");

  ok(await client.thread_set_model({ thread, model: "claudeAgent/claude-haiku-5-5" }));
  ok(await client.thread_set_reasoning({ thread, level: "high" }));
  ok(await client.thread_rename({ thread, name: "fap t3code renamed" }));
  ok(await client.thread_send({ thread, message: "third", delivery: "follow_up" }));
  expect(await said(thread)).toBe("echo: third");
  const settings = served.facts().flatMap((fact) => (fact.kind === "settings" ? [fact] : []));
  expect(settings.at(-1)).toMatchObject({
    model: "claude-haiku-5-5",
    reasoning: "high",
    prompt: "third",
  });

  expect((await latest(session, t3Thread)).title).toBe("fap t3code renamed");

  const copy = ok(
    await client.thread_create({ harness: "t3code", fork_from: thread, name: "fap t3code fork" }),
  );
  ok(
    await client.thread_send({
      thread: copy.thread.thread,
      message: "in the fork",
      delivery: "follow_up",
    }),
  );
  expect(await said(copy.thread.thread)).toBe("echo: in the fork");
  expect(served.facts().some((fact) => fact.kind === "fork" && fact.source === t3Thread)).toBe(
    true,
  );
  // A fork that names no model keeps what its source holds: T3's own default never replaces it.
  const settled = served.facts().flatMap((fact) => (fact.kind === "settings" ? [fact] : []));
  expect(settled.at(-1)).toMatchObject({
    model: "claude-haiku-5-5",
    reasoning: "high",
    prompt: "in the fork",
  });

  ok(await client.thread_close({ thread }));
  const view = await session.call("t3_thread_read", {
    threadId: t3Thread,
    view: "activity",
    limit: 1,
  });
  expect(view).toMatchObject({ thread: { archived: true } });
}, 120_000);

for (const noApproval of [false, true]) {
  test(`account_logout revokes ${noApproval ? "mcp-client session" : "OAuth token"}, drops the grant file, and re-signs in cleanly`, async () => {
    served = await serveT3(base, noApproval ? { FAKE_T3_NO_APPROVAL: "1" } : {});
    const stateDir = join(base, "state");
    for (const dir of ["skills", "memory"]) mkdirSync(join(base, dir), { recursive: true });
    const env = {
      ...process.env,
      ...served.env,
      FAP_DRIVERS_STATE: stateDir,
      FAP_DRIVERS_WORKSPACE: base,
      FAP_DRIVERS_SKILL_ROOTS: join(base, "skills"),
      FAP_DRIVERS_MEMORY_ROOT: join(base, "memory"),
    };
    const client = clientOf({
      ...resolveSettings({ env, handed_env: {}, home: base, bins: { t3code: FAKE_T3_CLI } }),
      env_given: false,
    });

    ok(await client.models({ harness: "t3code" }));
    const origin = findServer({ env, home: base }, systemSeams.alive).origin;
    const file = grantFile(stateDir, origin);
    const firstGrant = readGrant(file);
    expect(firstGrant).toBeDefined();
    expect(firstGrant?.kind).toBe(noApproval ? "mcp-client" : "oauth");
    if (noApproval) expect(typeof firstGrant?.sessionId).toBe("string");
    const firstToken = firstGrant?.token ?? "";

    const out = ok(await client.account_logout({ harness: "t3code" }));
    expect(out).toMatchObject({ harness: "t3code", surface: "mcp", signed_out: true });
    expect(existsSync(file)).toBe(false);
    const rejected = await openSession(systemSeams, origin, firstToken).catch(
      (error: unknown) => error,
    );
    expect(rejected).toBeInstanceOf(Unauthorized);

    // Repeating logout without a grant is a clean no-op, and a later call signs in afresh.
    expect(ok(await client.account_logout({ harness: "t3code" }))).toMatchObject({
      harness: "t3code",
      surface: "mcp",
      signed_out: true,
    });
    ok(await client.models({ harness: "t3code" }));
    const secondGrant = readGrant(file);
    expect(typeof secondGrant?.token).toBe("string");
    expect(secondGrant?.token).not.toBe(firstToken);
  }, 60_000);
}
