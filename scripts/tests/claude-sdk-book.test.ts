import { expect, test } from "bun:test";
import type { HarnessEvent, SteerOffer } from "../src/driver-kit/contract.ts";
import { turnCost } from "../src/drivers/claude-sdk/cost.ts";
import type { SdkQuery } from "../src/drivers/claude-sdk/load.ts";
import { cutShort, namedBy, steerBook } from "../src/drivers/claude-sdk/steers.ts";

const answered: string[] = [];
const offer = (id: string): SteerOffer => ({
  id,
  text: id,
  ack: () => answered.push(`ack ${id}`),
  refuse: () => answered.push(`refuse ${id}`),
  unknown: () => answered.push(`unknown ${id}`),
});

const events: HarnessEvent[] = [];
const io = { emit: (event: HarnessEvent) => void events.push(event) };

const queryCancelling = (cancelled: boolean): SdkQuery =>
  Object.assign(
    {
      interrupt: () => Promise.resolve(undefined),
      setModel: () => Promise.resolve(),
      applyFlagSettings: () => Promise.resolve(),
      supportedModels: () => Promise.resolve([]),
      accountInfo: () => Promise.resolve({}),
      close: () => undefined,
      [Symbol.asyncIterator]: async function* () {},
    },
    { cancelAsyncMessage: () => Promise.resolve(cancelled) },
  );

const bookOn = (cancelled: boolean) => steerBook(queryCancelling(cancelled), io);

test("a steer offered once the turn has decided it is done is not admitted", async () => {
  const book = bookOn(true);

  const done = await book.settle([]);

  expect(done).toBe(true);
  expect(book.take(offer("late"))).toBeUndefined();
});

test("a steer admitted before the decision keeps the turn open until it is answered", async () => {
  answered.length = 0;
  const book = bookOn(false);
  const uuid = book.take(offer("s1"));

  const first = await book.settle([]);
  const second = await book.settle(uuid === undefined ? [] : [uuid]);

  expect([first, second]).toEqual([false, true]);
  expect(answered).toEqual(["ack s1"]);
});

test("steers that ran together are answered by their run's result, whichever uuid it echoes", async () => {
  answered.length = 0;
  const book = bookOn(false);
  const one = book.take(offer("s1"));
  const two = book.take(offer("s2"));

  const open = await book.settle([]);
  book.started(one);
  book.started(two);
  const done = await book.settle(one === undefined ? [] : [one]);

  expect([open, done]).toEqual([false, true]);
  expect(answered).toEqual(["ack s1", "ack s2"]);
});

test("a result names its messages by the list and by the single echo", () => {
  expect(namedBy({ type: "result", user_message_uuids: ["a", "b"] })).toEqual(["a", "b"]);
  expect(namedBy({ type: "result", user_message_uuid: "c" })).toEqual(["c"]);
});

test("a record that stops inside a started steer's run is cut short", () => {
  const first = { type: "result", user_message_uuids: ["prompt"] };
  const started = { type: "command_lifecycle", state: "started", command_uuid: "steer" };
  const answer = { type: "result", user_message_uuid: "steer" };

  expect(cutShort([first, started])).toBe(true);
  expect(cutShort([first, started, answer])).toBe(false);
  expect(cutShort([first])).toBe(false);
  expect(cutShort([started, { type: "result", user_message_uuid: "prompt" }])).toBe(false);
});

test("a result without the per-result breakdown is charged the growth of the process total", () => {
  const meter = { total: 0 };
  const result = (total: number) => ({ type: "result", total_cost_usd: total });

  const one = turnCost(meter)(result(0.004));
  const two = turnCost(meter)(result(0.0075));

  expect(one["total_cost_usd"]).toBe(0.004);
  expect(two["total_cost_usd"]).toBeCloseTo(0.0035, 12);
});

test("an unknown baseline charges nothing rather than the process total", () => {
  const charged = turnCost({ total: undefined })({ type: "result", total_cost_usd: 0.07 });

  expect(charged["total_cost_usd"]).toBeUndefined();
});

test("a turn with two results is charged what both added", () => {
  const charge = turnCost({ total: 0.01 });
  const since = (cost: number) => ({ model: { costUSD: cost } });

  charge({ type: "result", total_cost_usd: 0.012, model_usage_since_last_result: since(0.002) });
  const last = charge({ type: "result", total_cost_usd: 0.015 });

  expect(last["total_cost_usd"]).toBeCloseTo(0.005, 12);
});

test("a turn with one result of unknown cost reports no total, not the part that is known", () => {
  const meter = { total: undefined };
  const charge = turnCost(meter);

  charge({ type: "result", total_cost_usd: 0.07 });
  const last = charge({ type: "result", total_cost_usd: 0.08 });
  const next = turnCost(meter)({ type: "result", total_cost_usd: 0.09 });

  expect(last["total_cost_usd"]).toBeUndefined();
  expect(next["total_cost_usd"]).toBeCloseTo(0.01, 12);
});
