import { readFileSync } from "node:fs";
import { eventsFile, parseLine } from "../core/events.ts";
import { asNumber, type Json } from "../core/files.ts";
import { localLink } from "../link/local.ts";
import type { Bench } from "./bench.ts";
import {
  expectOk,
  judge,
  loggedEvents,
  probe,
  required,
  startThread,
  type Check,
  type Kit,
} from "./clause.ts";

// The event clauses of the stream itself (references/fap-events.md section 13): every line has
// its place, every turn is one span, and a subscriber can start, stop and resume without a gap.

const LIFECYCLE = new Set(["turn_started", "steered", "turn_ended"]);

const twoTurns = async (kit: Kit, bench: Bench) => {
  const thread = await startThread(kit, bench, { prompt: probe("one") });
  required(await bench.result(thread, "t0001"), "the first turn");
  await bench.idle(thread);
  const firstEnd = Math.max(...loggedEvents(bench.dir(thread)).map((event) => event.seq ?? 0));
  expectOk(
    await bench.client.thread_send({ thread, message: probe("two"), delivery: "follow_up" }),
    "send",
  );
  required(await bench.result(thread, "t0002"), "the second turn");
  await bench.idle(thread);
  return { thread, firstEnd };
};

/** E01-SEQ: every line of both vocabularies has a seq, one more than the last, across runners. */
export const e01: Check = async (kit) => {
  const bench = kit.bench("e01");
  const { thread } = await twoTurns(kit, bench);
  const seqs = loggedEvents(bench.dir(thread)).map((event) => event.seq);
  return judge(
    [
      [seqs.length >= 4, `only ${seqs.length} lines for two turns`],
      [seqs.every((value, index) => value === index + 1), `seq runs ${seqs.join(",")}`],
    ],
    `seq 1..${seqs.length} over both vocabularies and two runners`,
  );
};

/** E05-TURN: each turn's lines lie between its turn_started and its turn_ended, nothing after. */
export const e05: Check = async (kit) => {
  const bench = kit.bench("e05");
  const { thread } = await twoTurns(kit, bench);
  const events = loggedEvents(bench.dir(thread));
  const problems = ["t0001", "t0002"].flatMap((turn) => {
    const own = events.filter((event) => event.turn_id === turn).map((event) => event.kind);
    const ended = own.indexOf("turn_ended");
    if (own[0] !== "turn_started") return [`${turn} begins with ${String(own[0])}`];
    if (ended !== own.length - 1)
      return [`${turn} has ${own.slice(ended + 1).join(",")} after it ended`];
    return [];
  });
  return judge(
    [[problems.length === 0, problems.join("; ")]],
    "every turn is one span from turn_started to turn_ended",
  );
};

/** E08-CURSOR: a subscription's first value names the seq its events start after. */
export const e08: Check = async (kit) => {
  const bench = kit.bench("e08");
  const thread = await startThread(kit, bench, { prompt: probe("cursor") });
  required(await bench.result(thread, "t0001"), "the turn");
  await bench.idle(thread);
  const link = localLink(bench.client.settings);
  const seen: { kind: string; seq?: number }[] = [];
  try {
    for await (const value of link.subscribe({ thread, replay: true, until_idle: true })) {
      const seq = "seq" in value && typeof value.seq === "number" ? { seq: value.seq } : {};
      seen.push({ kind: value.kind, ...seq });
    }
  } finally {
    await link.close();
  }
  const [first, next] = seen;
  return judge(
    [
      [first?.kind === "cursor", `the first value was ${JSON.stringify(first)}`],
      [
        first?.seq !== undefined && next?.seq === first.seq + 1,
        `the cursor said ${String(first?.seq)} and the first event was ${String(next?.seq)}`,
      ],
    ],
    "a subscription starts with its cursor, and its first event follows it",
  );
};

/** E10-RESUME: from_seq yields every line after it, a turn that began and ended since included. */
export const e10: Check = async (kit) => {
  const bench = kit.bench("e10");
  const { thread, firstEnd } = await twoTurns(kit, bench);
  const resumed: { kind: string; seq: number | undefined }[] = [];
  for await (const event of bench.client.events({
    thread,
    from_seq: firstEnd + 1,
    until_idle: true,
    vocabulary: 2,
  }))
    if (event.kind !== "idle") resumed.push({ kind: event.kind, seq: event.seq });
  // Vocabulary 2 shows the entity lines and the turn's lifecycle, not today's per-turn lines.
  const logged = readFileSync(eventsFile(bench.dir(thread)), "utf8")
    .split("\n")
    .flatMap((line): Json[] => {
      const event = parseLine(line);
      return event === undefined ? [] : [event];
    })
    .filter((event) => (asNumber(event["seq"]) ?? 0) > firstEnd)
    .filter((event) => event["v"] === 2 || LIFECYCLE.has(String(event["kind"])));
  return judge(
    [
      [resumed[0]?.kind === "turn_started", `the resumed stream began ${resumed[0]?.kind}`],
      [resumed.at(-1)?.kind === "turn_ended", `the resumed stream ended ${resumed.at(-1)?.kind}`],
      [
        resumed.length === logged.length,
        `${resumed.length} events resumed of the ${logged.length} logged after ${firstEnd}`,
      ],
    ],
    "a stream resumed from a seq misses nothing of a turn that ran while it was down",
  );
};

/** E19-DEGRADE: whatever the harness tells, vocabulary 2 carries the turn and its answer. */
export const e19: Check = async (kit) => {
  const bench = kit.bench("e19");
  const thread = await startThread(kit, bench, { prompt: probe("degrade") });
  required(await bench.result(thread, "t0001"), "the turn");
  const kinds: string[] = [];
  for await (const event of bench.client.events({
    thread,
    replay: true,
    until_idle: true,
    vocabulary: 2,
  }))
    kinds.push(event.kind);
  const told = kinds.some((kind) => kind === "message_chunk" || kind === "message");
  return judge(
    [
      [kinds[0] === "turn_started", `the stream began ${kinds[0]}`],
      [told, `no message in ${kinds.join(",")}`],
      [kinds.includes("turn_ended"), "no turn_ended"],
    ],
    "vocabulary 2 carries the turn, its answer and its end for any harness",
  );
};
