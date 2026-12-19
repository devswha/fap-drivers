import { expect, test } from "bun:test";
import {
  openRequests,
  requestPolicy,
  type RequestAsk,
  type Resolved,
} from "../src/core/requests/requests.ts";
import type { HarnessEvent } from "../src/driver-kit/contract.ts";
import { controlQueue } from "./support/control-queue.ts";
import { manualClock } from "./support/scripted-rpc.ts";

// core/requests/requests.ts (plan seam S3): a request is raised as a `request` event, resolved once, by a
// caller's answer, its deadline, the preset at once, or the end of the turn, and says how in a
// `request_resolved` event. No test sleeps: the deadline is the injected clock's.

const OPTIONS = [
  { option_id: "yes", name: "Allow", option_kind: "allow_once" },
  { option_id: "no", name: "Decline", option_kind: "reject_once" },
];

const ask = (policy: Pick<RequestAsk, "answer_ms" | "fallback">): RequestAsk => ({
  request_kind: "permission",
  approval_kind: "command",
  title: "Run ls",
  options: OPTIONS,
  ...policy,
});

const setup = () => {
  const events: HarnessEvent[] = [];
  const controls = controlQueue();
  const ended = new AbortController();
  const time = manualClock();
  const requests = openRequests({
    emit: (event) => events.push(event),
    controls: controls.items,
    clock: time.clock,
    ended: ended.signal,
  });
  const told = () => events.flatMap((event) => (event.type === "vocabulary" ? [event.event] : []));
  return { events, told, controls, ended, time, requests };
};

test("under the preset a request is answered at once by its fallback, and both events say so", async () => {
  const { told, requests } = setup();
  const resolved = await requests.raise(
    ask(requestPolicy("preset", { preset: "read-only", answer: { option_id: "no" } })),
  );
  expect(resolved).toEqual({
    outcome: "auto",
    answer: { option_id: "no" },
    by: { actor: "preset", preset: "read-only" },
  });
  const [raised, done] = told();
  expect(raised).toMatchObject({
    kind: "request",
    request_kind: "permission",
    approval_kind: "command",
    title: "Run ls",
    options: OPTIONS,
    blocking: true,
    fallback: { actor: "preset", preset: "read-only", answer: { option_id: "no" } },
  });
  expect(done).toEqual({
    kind: "request_resolved",
    request_id: raised?.kind === "request" ? raised.request_id : "",
    outcome: "auto",
    answer: { option_id: "no" },
    by: { actor: "preset", preset: "read-only" },
  });
});

test("a caller's valid answer before the deadline resolves the request; a later one is already_answered", async () => {
  const { told, controls, time, requests } = setup();
  const raising = requests.raise(
    ask(requestPolicy({ answer_ms: 60_000 }, { preset: "auto", answer: { option_id: "no" } })),
  );
  await time.slept;
  const [raised] = told();
  const request_id = raised?.kind === "request" ? raised.request_id : "";
  expect(raised).toMatchObject({ kind: "request", deadline: expect.any(String) });

  const by = { actor: "user", device: "d1" };
  const first = await controls.post({ kind: "answer", request_id, option_id: "yes", by });
  const second = await controls.post({ kind: "answer", request_id, option_id: "no", by });
  expect(first).toEqual({ ok: true, result: { outcome: "answered" } });
  expect(second).toMatchObject({ ok: false, code: "already_answered" });
  expect(await raising).toEqual({ outcome: "answered", answer: { option_id: "yes" }, by });
  expect(told().at(-1)).toEqual({
    kind: "request_resolved",
    request_id,
    outcome: "answered",
    answer: { option_id: "yes" },
    by,
  });
});

test("an answer naming no option of the request is refused and leaves it pending", async () => {
  const { told, controls, requests } = setup();
  const raising = requests.raise(ask(requestPolicy("wait", undefined)));
  const [raised] = told();
  const request_id = raised?.kind === "request" ? raised.request_id : "";
  const by = { actor: "user" };
  const wrong = await controls.post({ kind: "answer", request_id, option_id: "maybe", by });
  const none = await controls.post({ kind: "answer", request_id, by });
  expect(wrong).toMatchObject({ ok: false, code: "invalid_arguments" });
  expect(none).toMatchObject({ ok: false, code: "invalid_arguments" });
  expect(told()).toHaveLength(1);
  const right = await controls.post({ kind: "answer", request_id, option_id: "no", by });
  expect(right).toEqual({ ok: true, result: { outcome: "answered" } });
  expect((await raising).answer).toEqual({ option_id: "no" });
});

test("an answer to a request this turn never raised is not_found", async () => {
  const { controls } = setup();
  const answer = await controls.post({
    kind: "answer",
    request_id: "r-none",
    option_id: "yes",
    by: { actor: "user" },
  });
  expect(answer).toMatchObject({ ok: false, code: "not_found" });
});

test("the deadline passes: the fallback answers and the request is timed_out", async () => {
  const { told, time, requests } = setup();
  const raising = requests.raise(
    ask(requestPolicy({ answer_ms: 5_000 }, { preset: "auto", answer: { option_id: "no" } })),
  );
  await time.slept;
  time.advance();
  expect(await raising).toEqual({
    outcome: "timed_out",
    answer: { option_id: "no" },
    by: { actor: "preset", preset: "auto" },
  });
  expect(told().at(-1)).toMatchObject({ kind: "request_resolved", outcome: "timed_out" });
});

test("with wait, a request stays pending until the turn ends, which cancels it", async () => {
  const { told, ended, requests } = setup();
  const raising = requests.raise(ask(requestPolicy("wait", undefined)));
  expect(told()).toHaveLength(1);
  expect(requests.pending()).toBe(1);
  ended.abort();
  expect(await raising).toEqual({ outcome: "cancelled" });
  expect(told().at(-1)).toMatchObject({ kind: "request_resolved", outcome: "cancelled" });
  expect(requests.pending()).toBe(0);
});

test("an interrupt cancels the requests open when it comes; a later interrupt signal governs later ones", async () => {
  const events: HarnessEvent[] = [];
  let interrupt = new AbortController();
  const requests = openRequests({
    emit: (event) => events.push(event),
    controls: controlQueue().items,
    clock: manualClock().clock,
    ended: new AbortController().signal,
    interrupted: () => interrupt.signal,
  });
  const first = requests.raise(ask(requestPolicy("wait", undefined)));
  interrupt.abort();
  expect(await first).toEqual({ outcome: "cancelled" });
  expect(await requests.raise(ask(requestPolicy("wait", undefined)))).toEqual({
    outcome: "cancelled",
  });
  interrupt = new AbortController();
  void requests.raise(ask(requestPolicy("wait", undefined)));
  expect(requests.pending()).toBe(1);
});

test("a request raised after the turn ended is cancelled at once", async () => {
  const { told, ended, requests } = setup();
  ended.abort();
  expect(await requests.raise(ask(requestPolicy("wait", undefined)))).toEqual({
    outcome: "cancelled",
  });
  expect(told().map((event) => event.kind)).toEqual(["request", "request_resolved"]);
});

test("a control that is no answer is passed on, unsettled, to whoever reads the rest", async () => {
  const { controls, requests } = setup();
  void controls.post({ kind: "cancel_entity", entity: "terminal", entity_id: "term-1" });
  const iterator = requests.others[Symbol.asyncIterator]();
  const next = await iterator.next();
  expect(next.value).toMatchObject({ kind: "cancel_entity", entity_id: "term-1" });
});

test("a request with options takes a cancelled answer, which names no option", async () => {
  const { controls, requests, told } = setup();
  const raising = requests.raise(ask(requestPolicy("wait", undefined)));
  const [raised] = told();
  const request_id = raised?.kind === "request" ? raised.request_id : "";
  const by = { actor: "user" };
  const other = await controls.post({ kind: "answer", request_id, answer: { outcome: "x" }, by });
  expect(other).toMatchObject({ ok: false, code: "invalid_arguments" });
  const cancel = await controls.post({
    kind: "answer",
    request_id,
    answer: { outcome: "cancelled" },
    by,
  });
  expect(cancel).toEqual({ ok: true, result: { outcome: "answered" } });
  expect(await raising).toEqual({
    outcome: "answered",
    answer: { answer: { outcome: "cancelled" } },
    by,
  });
});

test("a request's own check refuses an answer it cannot take, and leaves it pending", async () => {
  const { controls, requests, told } = setup();
  const raising = requests.raise({
    request_kind: "elicitation",
    title: "Your name?",
    check: (answer) => (answer === "ok" ? undefined : "answer must be ok."),
    ...requestPolicy("wait", undefined),
  });
  const [raised] = told();
  const request_id = raised?.kind === "request" ? raised.request_id : "";
  expect(raised).not.toHaveProperty("check");
  const by = { actor: "user" };
  const bad = await controls.post({ kind: "answer", request_id, answer: "no", by });
  expect(bad).toEqual({ ok: false, code: "invalid_arguments", message: "answer must be ok." });
  await controls.post({ kind: "answer", request_id, answer: "ok", by });
  expect((await raising).answer).toEqual({ answer: "ok" });
});

test("the harness withdraws or finishes a pending request itself, once", async () => {
  const { controls, requests, told } = setup();
  const withdrawn = Promise.withResolvers<Resolved>();
  const raising = requests.raise({
    ...ask(requestPolicy("wait", undefined)),
    withdrawn: withdrawn.promise,
  });
  const [raised] = told();
  const request_id = raised?.kind === "request" ? raised.request_id : "";
  expect(raised).not.toHaveProperty("withdrawn");
  const resolved = {
    outcome: "answered",
    answer: { action: "accept" },
    by: { actor: "agent" },
  } as const;
  withdrawn.resolve(resolved);
  expect(await raising).toEqual(resolved);
  expect(told().at(-1)).toEqual({ kind: "request_resolved", request_id, ...resolved });
  const late = await controls.post({
    kind: "answer",
    request_id,
    option_id: "yes",
    by: { actor: "user" },
  });
  expect(late).toMatchObject({ ok: false, code: "already_answered" });
});
