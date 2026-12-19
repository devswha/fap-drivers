import { isRecord } from "../core/disk/files.ts";
import type { Preset } from "../driver-kit/capabilities.ts";
import type { RequestsSetting } from "../driver-kit/contract.ts";
import type { Bench } from "./bench.ts";
import { WAIT_MS } from "./bench.ts";
import { expectOk, judge, probe, required, startThread, type Check, type Kit } from "./clause.ts";

// The event clauses of requests (references/fap-events.md section 6): a harness in the kit's
// `approve` mode asks one approval of each kind, and each becomes a `request` resolved once. A
// harness that raises no request through the kit's peer is not judged here: `not_claimed`.

type Seen = {
  readonly kind: string;
  readonly seq: number;
  readonly request_id?: string;
  readonly outcome?: string;
  readonly by?: unknown;
  readonly deadline?: string;
};

const seenOf = (event: Readonly<Record<string, unknown>>): Seen => ({
  kind: String(event["kind"]),
  seq: typeof event["seq"] === "number" ? event["seq"] : 0,
  ...(typeof event["request_id"] === "string" ? { request_id: event["request_id"] } : {}),
  ...(typeof event["outcome"] === "string" ? { outcome: event["outcome"] } : {}),
  ...(event["by"] === undefined ? {} : { by: event["by"] }),
  ...(typeof event["deadline"] === "string" ? { deadline: event["deadline"] } : {}),
});

// The thread's request lines once `done` says so, or the turn ends, or the wait runs out.
const watch = async (
  bench: Bench,
  thread: string,
  done: (seen: readonly Seen[]) => boolean,
  replay = true,
): Promise<Seen[]> => {
  const seen: Seen[] = [];
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(), WAIT_MS);
  try {
    for await (const event of bench.client.events({
      thread,
      vocabulary: 2,
      replay,
      signal: stop.signal,
    })) {
      const json: Readonly<Record<string, unknown>> = { ...event };
      const one = seenOf(json);
      if (one.kind === "request" || one.kind === "request_resolved" || one.kind === "turn_ended")
        seen.push(one);
      if (done(seen) || one.kind === "turn_ended") break;
    }
  } finally {
    clearTimeout(timer);
  }
  return seen;
};

const asking = (kit: Kit, part: string) => kit.bench(part, { modes: ["approve"] });

const open = async (kit: Kit, bench: Bench, requests: RequestsSetting, preset?: Preset) =>
  startThread(kit, bench, {
    prompt: probe("ask"),
    requests,
    ...(preset === undefined ? {} : { permission_preset: preset }),
  });

const raised = (seen: readonly Seen[]) => seen.filter((one) => one.kind === "request");
const resolved = (seen: readonly Seen[]) => seen.filter((one) => one.kind === "request_resolved");
const NONE = { verdict: "not_claimed", detail: "the harness raised no request" } as const;

const settle = async (bench: Bench, thread: string): Promise<void> => {
  expectOk(await bench.client.thread_interrupt({ thread }), "interrupt");
  required(await bench.result(thread, "t0001"), "the turn");
};

/** E11-PENDING: a request still waiting is delivered again to a new subscriber, and listed. */
export const e11: Check = async (kit) => {
  const bench = asking(kit, "e11");
  const thread = await open(kit, bench, "wait");
  const first = raised(await watch(bench, thread, (seen) => raised(seen).length > 0));
  if (first.length === 0) return NONE;
  const again = raised(await watch(bench, thread, (seen) => raised(seen).length > 0, false));
  const listed = expectOk(await bench.client.thread_read({ thread }), "read").requests;
  await settle(bench, thread);
  const id = first[0]?.request_id;
  return judge(
    [
      [again[0]?.request_id === id, `a new subscriber saw ${JSON.stringify(again)}`],
      [listed.some((each) => each.request_id === id), "thread_read did not list it"],
    ],
    "a pending request reaches every new subscriber and thread_read",
  );
};

/** E12-ONCE: one answer resolves a request; a second is already_answered. */
export const e12: Check = async (kit) => {
  const bench = asking(kit, "e12");
  const thread = await open(kit, bench, "wait");
  const [request] = raised(await watch(bench, thread, (seen) => raised(seen).length > 0));
  if (request?.request_id === undefined) return NONE;
  const read = expectOk(await bench.client.thread_read({ thread }), "read").requests;
  const option = read.find((each) => each.request_id === request.request_id)?.options?.[0];
  const offered = isRecord(option) ? option["option_id"] : undefined;
  const option_id = typeof offered === "string" ? offered : undefined;
  const answer = {
    thread,
    request_id: request.request_id,
    ...(option_id === undefined ? { answer: "ok" } : { option_id }),
  };
  const firstAnswer = await bench.client.request_answer(answer);
  const second = await bench.client.request_answer(answer);
  await settle(bench, thread);
  return judge(
    [
      [firstAnswer.kind === "ok", "the first answer was refused"],
      [
        second.kind === "error" && second.error.code === "already_answered",
        `a second answer answered ${second.kind === "error" ? second.error.code : "ok"}`,
      ],
    ],
    "exactly one answer resolves a request",
  );
};

/** E13-CANCEL: an interrupt resolves the requests still waiting `cancelled`. */
export const e13: Check = async (kit) => {
  const bench = asking(kit, "e13");
  const thread = await open(kit, bench, "wait");
  const [request] = raised(await watch(bench, thread, (seen) => raised(seen).length > 0));
  if (request === undefined) return NONE;
  await settle(bench, thread);
  const ends = resolved(await watch(bench, thread, () => false));
  const its = ends.find((one) => one.request_id === request.request_id);
  return judge(
    [[its?.outcome === "cancelled", `the waiting request ended ${String(its?.outcome)}`]],
    "an interrupt cancels a waiting request",
  );
};

/** E14-DEADLINE: with no answer in its window a request is resolved by its fallback, timed_out. */
export const e14: Check = async (kit) => {
  const bench = asking(kit, "e14");
  const thread = await open(kit, bench, { answer_ms: 300 });
  const seen = await watch(bench, thread, () => false);
  if (raised(seen).length === 0) return NONE;
  required(await bench.result(thread, "t0001"), "the turn");
  const outcomes = resolved(seen).map((one) => one.outcome);
  return judge(
    [
      [
        raised(seen).every((one) => one.deadline !== undefined),
        "a windowed request named no deadline",
      ],
      [
        outcomes.length === raised(seen).length && outcomes.every((one) => one === "timed_out"),
        `the windows closed ${outcomes.join(",")}`,
      ],
    ],
    "an unanswered request is resolved by its fallback when its window closes",
  );
};

/** E15-PRESET: under the preset a request is answered at once, `auto`, by the preset. */
export const e15: Check = async (kit) => {
  const bench = asking(kit, "e15");
  const thread = await open(kit, bench, "preset");
  const seen = await watch(bench, thread, () => false);
  if (raised(seen).length === 0) return NONE;
  required(await bench.result(thread, "t0001"), "the turn");
  const ends = resolved(seen);
  const byPreset = ends.every(
    (one) =>
      typeof one.by === "object" && one.by !== null && Reflect.get(one.by, "actor") === "preset",
  );
  return judge(
    [
      [
        ends.every((one) => one.outcome === "auto"),
        `outcomes ${ends.map((one) => one.outcome).join(",")}`,
      ],
      [byPreset, "a preset answer did not name the preset"],
      [
        raised(seen).every((one) => one.deadline === undefined),
        "a preset request named a deadline",
      ],
    ],
    "the preset answers at once and says so",
  );
};

/** E23-ASKED: under every preset each approval is a request before anything resolves it. */
export const e23: Check = async (kit) => {
  const problems: string[] = [];
  let any = false;
  for (const preset of kit.driver.capabilities.presets) {
    const bench = asking(kit, `e23-${preset}`);
    const thread = await open(kit, bench, "preset", preset);
    const seen = await watch(bench, thread, () => false);
    required(await bench.result(thread, "t0001"), "the turn");
    // A resolution with no request before it is a claim too, and the check below fails it.
    any ||= raised(seen).length > 0 || resolved(seen).length > 0;
    for (const end of resolved(seen)) {
      const ask = raised(seen).find((one) => one.request_id === end.request_id);
      if (ask === undefined || ask.seq > end.seq)
        problems.push(`${preset}: ${String(end.request_id)} resolved unasked`);
    }
    const asked = bench.facts().filter((fact) => fact.kind === "approval").length;
    if (asked !== raised(seen).length)
      problems.push(`${preset}: ${asked} approvals, ${raised(seen).length} requests`);
  }
  if (!any) return NONE;
  return judge(
    [[problems.length === 0, problems.join("; ")]],
    "every approval is a request first, under every preset",
  );
};
