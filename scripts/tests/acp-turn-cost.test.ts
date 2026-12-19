import { expect, test } from "bun:test";
import type { Frame } from "../src/driver-kit/specs.ts";
import type { Session } from "../src/wire/acp/session.ts";
import { finishTurn, reduceTurn, type AcpTurn } from "../src/wire/acp/turn.ts";
import { newFold } from "../src/wire/acp/updates.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readSession, saveSession } from "../src/core/thread-store/store.ts";

// ACP's `usage_update.cost` is the session's cumulative cost, so a turn is charged what it added:
// the growth from the session's last known cost to the last one the turn saw. A new session starts
// at 0; a resumed or loaded one has no known baseline, and its first turn carries no cost rather
// than the session's. Only a cost in USD is a `cost_usd`.

const sessionAt = (usd: number | undefined): Session => ({
  id: "s1",
  granted: {},
  steering: false,
  options: { current: [] },
  told: { done: true },
  refused: [],
  cost: { usd },
});
const begun = (session: Session): AcpTurn => ({
  id: "p1",
  version: "v1",
  session,
  fold: newFold("t0001"),
  text: "",
  ...(session.cost.usd === undefined ? {} : { costFrom: session.cost.usd }),
});
const cost = (amount: number, currency = "USD"): Frame => ({
  jsonrpc: "2.0",
  method: "session/update",
  params: {
    sessionId: "s1",
    update: { sessionUpdate: "usage_update", used: 1, size: 2, cost: { amount, currency } },
  },
});
const end: Frame = { jsonrpc: "2.0", id: "p1", result: { stopReason: "end_turn" } };
const run = (session: Session, frames: readonly Frame[]) =>
  finishTurn(frames.reduce<AcpTurn>((state, frame) => reduceTurn(state, frame)[0], begun(session)));

test("a new session's first turn is charged the cost the agent reports, its last one", async () => {
  const session = sessionAt(0);
  expect(await run(session, [cost(0.1), cost(0.1615), end])).toMatchObject({ cost_usd: 0.1615 });
  expect(session.cost.usd).toBe(0.1615);
});

test("a later turn is charged only what it added to the session's cost", async () => {
  const outcome = await run(sessionAt(0.1615), [cost(0.1751), end]);
  expect(outcome.cost_usd).toBeCloseTo(0.0136, 10);
});

test("with no known baseline, or no cost in USD, the turn carries no cost", async () => {
  const resumed = sessionAt(undefined);
  expect(await run(resumed, [cost(0.5), end])).not.toHaveProperty("cost_usd");
  // The resumed session's cost is known from then on, so its next turn is charged.
  expect(resumed.cost.usd).toBe(0.5);
  expect(await run(sessionAt(0), [cost(3, "EUR"), end])).not.toHaveProperty("cost_usd");
  expect(await run(sessionAt(0), [end])).not.toHaveProperty("cost_usd");
});

test("a finished turn hands back the session's cost on its ref, the next runner's baseline", async () => {
  const outcome = await run(sessionAt(0.1611), [cost(0.1746), end]);
  expect(outcome.cost_usd).toBeCloseTo(0.0135, 10);
  expect(outcome.session_ref).toEqual({ id: "s1", cost_usd: 0.1746 });
});

test("the stored session ref keeps the cost it was handed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "acp-cost-"));
  try {
    await saveSession(dir, { id: "s1", cost_usd: 0.1746 });
    expect(await readSession(dir)).toEqual({ id: "s1", cost_usd: 0.1746 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
