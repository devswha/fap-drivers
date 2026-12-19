import { afterEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Refusal } from "../core/primitives/result.ts";
import { ALLOW_VAR } from "./env.ts";
import {
  envState,
  STATE_PER_CALLER,
  STATE_PER_DEVICE,
  STATE_WINDOW_MS,
  TOKEN_LENGTH,
} from "./env-state.ts";

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const NOW = Date.parse("2026-12-01T16:00:00Z");

const machine = async () => {
  const state = await mkdtemp(join(tmpdir(), "lane-env-state-"));
  dirs.push(state);
  return state;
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

const tokenOf = async (state: string, env: Record<string, string>, now = NOW) =>
  (
    await envState({ state, env: { [ALLOW_VAR]: "TOKEN,REGION", ...env }, now }, "caller-a", [
      "TOKEN",
    ])
  ).state;

test("the token is fixed-length and opaque, the same for the same values, other for another value", async () => {
  const state = await machine();
  const first = await tokenOf(state, { TOKEN: "value-0001" });
  expect(first).toMatch(new RegExp(`^[0-9a-f]{${TOKEN_LENGTH}}$`));
  expect(await tokenOf(state, { TOKEN: "value-0001" })).toBe(first);
  expect(await tokenOf(state, { TOKEN: "value-0002" })).not.toBe(first);
  expect(first).not.toContain("value-0001");
});

test("a changed allow-list (re-config) and a reset state folder (restart with a new key) change the token", async () => {
  const state = await machine();
  const first = await tokenOf(state, { TOKEN: "value-0001" });
  const reconfigured = (
    await envState(
      { state, env: { [ALLOW_VAR]: "TOKEN", TOKEN: "value-0001" }, now: NOW },
      "caller-a",
      ["TOKEN"],
    )
  ).state;
  expect(reconfigured).not.toBe(first);
  expect(await tokenOf(await machine(), { TOKEN: "value-0001" })).not.toBe(first);
});

test("the key stays on the machine, readable by its owner only", async () => {
  const state = await machine();
  await tokenOf(state, { TOKEN: "value-0001" });
  const key = join(state, "lane", "env-check", "state.key");
  expect((await stat(key)).mode & 0o777).toBe(0o600);
  expect((await readFile(key, "utf8")).trim()).toMatch(/^[0-9a-f]{64}$/);
});

test("a name the machine does not list is refused with no token", async () => {
  const state = await machine();
  expect(
    await refusalOf(() =>
      envState({ state, env: { [ALLOW_VAR]: "TOKEN" }, now: NOW }, "caller-a", ["HOME"]),
    ),
  ).toMatchObject({ code: "scope_denied", details: { reason: "env_not_listed", names: ["HOME"] } });
});

test("asks are bounded per caller on the clock, spend no challenge, and free after the window", async () => {
  const state = await machine();
  for (let ask = 0; ask < STATE_PER_CALLER; ask += 1) await tokenOf(state, { TOKEN: "value-0001" });
  expect(await refusalOf(() => tokenOf(state, { TOKEN: "value-0001" }))).toMatchObject({
    details: { reason: "rate_limited", limit: STATE_PER_CALLER },
  });
  expect(await tokenOf(state, { TOKEN: "value-0001" }, NOW + STATE_WINDOW_MS)).toMatch(
    /^[0-9a-f]+$/,
  );
  expect(existsSync(join(state, "lane", "env-check", "issued.jsonl"))).toBe(false);
});

test("callers that rename themselves still meet the machine's bound", async () => {
  const state = await machine();
  const env = { [ALLOW_VAR]: "TOKEN", TOKEN: "value-0001" };
  for (let ask = 0; ask < STATE_PER_DEVICE; ask += 1)
    await envState({ state, env, now: NOW }, `renamed-${ask}`, ["TOKEN"]);
  expect(
    await refusalOf(() => envState({ state, env, now: NOW }, "renamed-new", ["TOKEN"])),
  ).toMatchObject({ details: { reason: "rate_limited", limit: STATE_PER_DEVICE } });
}, 60_000);
