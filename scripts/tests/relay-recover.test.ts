import { afterEach, beforeEach, expect, test } from "bun:test";
import type { StepRecord, TurnIo } from "../src/driver-kit/contract.ts";
import type { Baseline } from "../src/driver-kit/relay-record.ts";
import {
  releasedSince,
  settleCut,
  SHIPPED_GATES,
  type Gates,
} from "../src/driver-kit/relay-recover.ts";
import { typedOf, type Relay } from "../src/driver-kit/relay-sdk.ts";
import { answerOf, baselineOf, readReach, type Turn } from "../src/driver-kit/relay-steps.ts";
import { asText, isRecord, type Json } from "../src/core/disk/files.ts";
import { testEnv } from "./support/client.ts";
import { createThreadSdk, SDK_VERSION } from "./support/fake-omo-sdk.ts";
import { delivered, DEVICE } from "./support/omo-rig.ts";
import { makeRig, type Rig } from "./support/rig.ts";

// How a cut send is settled and an answer is owned, on every side of the two release gates. The
// gates are parameters: the driver passes the compiled constants (both unset at every released
// omo), these tests pass their own, so no deployable setting can open them.

const OPEN = "5.1.0";
const FLOOR_ONLY: Gates = { floor: OPEN, resend: undefined };
const BOTH: Gates = { floor: OPEN, resend: OPEN };
const KEY = "fap-drivers/test/t0002/send";

let rig: Rig;

beforeEach(() => {
  rig = makeRig();
});

afterEach(() => {
  rig.release();
  rig.dispose();
});

type Sdk = ReturnType<typeof createThreadSdk>;

// The relay as the driver sees it, over the omo SDK stand-in, in this process.
const relayOver = (sdk: Sdk): Relay => ({
  call: async (op, args) => {
    const { message, delivery, ...rest } = args;
    const answer: unknown =
      op === "thread_read"
        ? await sdk.read(rest)
        : op === "thread_messages"
          ? await sdk.messages({ thread: rest["thread"] })
          : op === "thread_send"
            ? await sdk.send({
                ...rest,
                text: message,
                ...(delivery === undefined ? {} : { mode: delivery }),
              })
            : { kind: "error", error: { code: "unsupported", message: op } };
    return typedOf(isRecord(answer) ? answer : undefined);
  },
  devices: async () => [],
  version: SDK_VERSION,
  dispose: async () => undefined,
});

type Setup = {
  readonly turn: Turn;
  readonly steps: StepRecord[];
  readonly sdk: Sdk;
  readonly read: () => Promise<Json>;
};

// A session that already took `earlier` (an earlier turn's message), and a turn about to send
// `text` whose baseline is read now, as the driver reads it before a send (`floor`: the gated
// read with durable item ids).
const turnAfter = async (earlier: string, text: string, floor: boolean): Promise<Setup> => {
  if (floor) rig.set("FAKE_RELAY_ITEM_IDS", "1");
  const sdk = createThreadSdk({ env: testEnv(rig) });
  const opened = await sdk.create({ device: DEVICE, cwd: rig.base });
  const id = isRecord(opened) ? (asText(opened["thread"]) ?? "") : "";
  const target = `${DEVICE}/${id}`;
  await sdk.send({ thread: target, text: earlier });
  const read = async (): Promise<Json> => {
    const answer: unknown = await sdk.read({ thread: target });
    return isRecord(answer) ? answer : {};
  };
  const steps: StepRecord[] = [];
  const io: TurnIo = {
    emit: () => undefined,
    recorded: async () => ({ lines: [], stderr: "", steps }),
    record: async (entry) => {
      steps.push(entry);
    },
    session: () => undefined,
    spawn: () => {
      throw new Error("a relay turn starts no process");
    },
    interrupted: new AbortController().signal,
    interruptAnswered: async () => undefined,
    interruptTaken: () => undefined,
    steers: (async function* () {})(),
    controls: (async function* () {})(),
  };
  const baseline: Baseline = baselineOf(await read(), [text], floor);
  const turn: Turn = {
    ref: id,
    target,
    sent: [text],
    io,
    relay: relayOver(sdk),
    key: "fap-drivers/test/t0002",
    baseline,
    reach: "window",
  };
  return { turn, steps, sdk, read };
};

const lastAnswer = (steps: readonly StepRecord[]) => steps.at(-1);

test("both gates are closed at the released omo and open only from their releases", () => {
  expect(releasedSince(SDK_VERSION, SHIPPED_GATES.floor)).toBe(false);
  expect(releasedSince(SDK_VERSION, SHIPPED_GATES.resend)).toBe(false);
  expect(releasedSince("5.1.83", "5.1.90")).toBe(false);
  expect(releasedSince("5.1.90", "5.1.90")).toBe(true);
  expect(releasedSince("5.2.0", "5.1.90")).toBe(true);
  expect(releasedSince("dev", OPEN)).toBe(false);
  expect(releasedSince(undefined, OPEN)).toBe(false);
});

test("at the shipped read a cut send is uncertain even when the session shows its text", async () => {
  const { turn, steps, sdk } = await turnAfter("earlier", "mine", false);
  await sdk.send({ thread: turn.target, text: "mine", idempotency_key: KEY });

  const outcome = await settleCut(turn, KEY, "mine", SHIPPED_GATES);

  expect(outcome.kind).toBe("lost");
  expect(lastAnswer(steps)).toMatchObject({
    answer: { kind: "error", error: { code: "delivery_unknown" } },
  });
  expect(delivered("mine")).toBe(1);
});

test("after a durable floor a cut send the session took is found and never sent again", async () => {
  const { turn, steps, sdk } = await turnAfter("earlier", "mine", true);
  await sdk.send({ thread: turn.target, text: "mine", idempotency_key: KEY });

  const outcome = await settleCut(turn, KEY, "mine", FLOOR_ONLY);

  expect(outcome.kind).toBe("delivered");
  expect(delivered("mine")).toBe(1);
  expect(lastAnswer(steps)).toMatchObject({
    answer: { kind: "ok", json: { recovered: "found_after_floor" } },
  });
});

test("an earlier turn's identical message below the floor is not taken for the cut send", async () => {
  const { turn, steps } = await turnAfter("same text", "same text", true);

  const outcome = await settleCut(turn, KEY, "same text", FLOOR_ONLY);

  expect(outcome.kind).toBe("lost");
  expect(delivered("same text")).toBe(1);
  expect(lastAnswer(steps)).toMatchObject({ answer: { error: { code: "delivery_unknown" } } });
});

test("a floor the session does not hold is uncertain, never a recovery", async () => {
  const { turn, steps } = await turnAfter("earlier", "mine", true);
  const stray = { ...turn, baseline: { after: "entry-99:0" } };

  const outcome = await settleCut(stray, KEY, "mine", BOTH);

  expect(outcome.kind).toBe("lost");
  expect(lastAnswer(steps)).toMatchObject({ answer: { error: { code: "delivery_unknown" } } });
  expect(delivered("mine")).toBe(0);
});

test("with both gates open a cut send the session lacks is sent again under its key, once", async () => {
  const { turn, sdk } = await turnAfter("earlier", "mine", true);

  expect((await settleCut(turn, KEY, "mine", BOTH)).kind).toBe("delivered");
  await sdk.send({ thread: turn.target, text: "mine", idempotency_key: KEY });

  expect(delivered("mine")).toBe(1);
});

test("at the shipped read an answer is owned only when the tail shows one more of the message", async () => {
  const { turn, sdk, read } = await turnAfter("same text", "same text", false);
  const before = await read();

  expect(turn.baseline).toEqual({ matches: 1, source: "live", reach: "window" });
  expect(answerOf(before, turn.sent, turn.baseline)).toBeUndefined();
  await sdk.send({ thread: turn.target, text: "same text", idempotency_key: KEY });
  const after = await read();
  expect(answerOf(after, turn.sent, turn.baseline)).toBe("pong");
  expect(answerOf({ ...after, source: "session_file" }, turn.sent, turn.baseline)).toBeUndefined();
  expect(answerOf({ ...after, source_incomplete: true }, turn.sent, turn.baseline)).toBeUndefined();
  expect(answerOf(after, turn.sent, {})).toBeUndefined();
});

test("from MESSAGES_SINCE a turn reads threads.messages, and one omo cuts is a size-limit error", async () => {
  const { turn } = await turnAfter("earlier", "mine", false);
  const messages = { ...turn, reach: "messages" as const };

  const whole = await readReach(messages);
  // The SDK stand-in reads its switches when it is made: one made after this one sees the cut.
  rig.set("FAKE_RELAY_MESSAGES_FIT", "1");
  const cut = await readReach({
    ...messages,
    relay: relayOver(createThreadSdk({ env: testEnv(rig) })),
  });

  expect(whole).toMatchObject({ kind: "ok", json: { truncated: false } });
  expect(cut).toMatchObject({ kind: "error", error: { code: "read_size_limit" } });
  expect(cut.kind === "error" ? cut.error.message : "").toMatch(/session's \d+ messages/);
});
