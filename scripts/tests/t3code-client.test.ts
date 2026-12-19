import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { capabilities, wait } from "../src/drivers/t3code/client.ts";
import { connect, usableHere, type Where } from "../src/drivers/t3code/connect.ts";
import { grantFile } from "../src/drivers/t3code/auth.ts";
import { post, ToolFailed, Unreachable } from "../src/drivers/t3code/mcp.ts";
import { fakeT3, ORIGIN, writeRuntime } from "./support/fake-t3-fetch.ts";
import { virtualClock } from "./support/virtual-clock.ts";

let home: string;
let where: Where;

beforeEach(() => {
  home = mkdtempSync(join(realpathSync(tmpdir()), "t3code-client-"));
  where = { t3: "/bin/t3", env: {}, home, stateDir: join(home, "state") };
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

const PROVIDERS = { runtimeMode: "full-access", providers: [] };

test("a request with no answer fails Unreachable once the clock passes its deadline", async () => {
  const time = virtualClock();
  const t3 = fakeT3(time.clock);
  const failed = post(t3.seams, `${ORIGIN}/never`, { headers: {}, body: "" }, 5_000).catch(
    (error: unknown) => error,
  );
  await time.approach(4_999);
  await time.advance(1);
  expect(await failed).toBeInstanceOf(Unreachable);
});

test("the sign-in takes the highest access offered, revokes the owner session and keeps the token in one 0600 file", async () => {
  writeRuntime(home);
  const t3 = fakeT3(virtualClock().clock, {
    tools: { orchestrator_capabilities: () => PROVIDERS },
  });

  const connected = await connect(t3.seams, where);

  expect(connected.grant).toMatchObject({ access: "full-access", kind: "oauth" });
  expect(t3.argvs.map((argv) => argv.slice(1, 4))).toEqual([
    ["auth", "session", "issue"],
    ["auth", "session", "revoke"],
  ]);
  const file = grantFile(where.stateDir, ORIGIN);
  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(readFileSync(file, "utf8")).toContain(connected.grant.token);
  expect(t3.argvs.flat().some((arg) => arg.includes(connected.grant.token))).toBe(false);
});

test("without an approval endpoint the sign-in falls back to an mcp-client session at approval-required", async () => {
  writeRuntime(home);
  const t3 = fakeT3(virtualClock().clock, { approval: false });

  const connected = await connect(t3.seams, where);

  expect(connected.grant).toMatchObject({ access: "approval-required", kind: "mcp-client" });
  expect(t3.argvs.at(-1)).toContain("mcp-client");
});

test("a 401 signs in again once and the call goes through on the new token", async () => {
  writeRuntime(home);
  const t3 = fakeT3(virtualClock().clock, {
    tools: { orchestrator_capabilities: () => PROVIDERS },
  });
  const { session, grant } = await connect(t3.seams, where);
  t3.expire();

  expect(await capabilities(session)).toEqual(PROVIDERS);

  const fresh = JSON.parse(readFileSync(grantFile(where.stateDir, ORIGIN), "utf8"));
  expect(fresh.token).not.toBe(grant.token);
  expect(t3.argvs.filter((argv) => argv.includes("issue"))).toHaveLength(2);
});

test("a tool's refusal carries T3's code, and an answer of the wrong shape is unexpected_answer", async () => {
  writeRuntime(home);
  const t3 = fakeT3(virtualClock().clock, {
    tools: {
      t3_thread_wait: () => ({ refuse: { code: "run_not_found", message: "no run" } }),
      orchestrator_capabilities: () => ({ providers: "none" }),
    },
  });
  const { session } = await connect(t3.seams, where);

  const refused = await wait(session, { threadId: "t", runId: "r", timeoutMs: 1 }).catch(
    (error: unknown) => error,
  );
  const odd = await capabilities(session).catch((error: unknown) => error);

  expect(refused).toBeInstanceOf(ToolFailed);
  expect(refused).toMatchObject({ code: "run_not_found", tool: "t3_thread_wait" });
  expect(odd).toMatchObject({ code: "unexpected_answer" });
});

test("usable() names why no session can be had: no server, an old server, a refused sign-in", async () => {
  const t3 = fakeT3(virtualClock().clock);
  expect(await usableHere(t3.seams, where)).toMatchObject({
    ok: false,
    reason: "no_running_server",
  });

  writeRuntime(home, "0.1.12");
  expect(await usableHere(t3.seams, where)).toMatchObject({ ok: false, reason: "t3_too_old" });

  writeRuntime(home);
  const refusing = fakeT3(virtualClock().clock, { refuseIssue: true });
  expect(await usableHere(refusing.seams, where)).toMatchObject({
    ok: false,
    reason: "sign_in_refused",
  });
  expect(await usableHere(t3.seams, where)).toEqual({ ok: true });
});
