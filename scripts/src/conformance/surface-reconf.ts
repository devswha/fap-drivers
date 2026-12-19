import { join } from "node:path";
import { waitForFile } from "../core/disk/files.ts";
import { readRecord, readSession } from "../core/thread-store/store.ts";
import type { Level } from "../driver-kit/capabilities.ts";
import { WAIT_MS, type Bench } from "./bench.ts";
import type { Fact } from "./protocol.ts";
import {
  expectOk,
  judge,
  launches,
  notClaimed,
  probe,
  required,
  startThread,
  type Check,
  type Judged,
  type Kit,
} from "./clause.ts";

// C20: a live reconfigure. What each turn ran with is read from the settings fact the harness
// recorded for that turn's prompt, so a change queued behind a held turn is judged turn by turn.

const otherModel = async (kit: Kit, bench: Bench, current: string): Promise<string> => {
  if (kit.driver.capabilities.models === "free") return `conformance-model-${crypto.randomUUID()}`;
  const listed = expectOk(await bench.client.models({ harness: kit.driver.id }), "models");
  return required(listed.models.find((model) => model.id !== current)?.id, "a second listed model");
};

// The settings fact the harness wrote right after reading the prompt that carries `text`, in
// one snapshot of the record, so each prompt is matched to its own observation.
const settingsFor = (facts: readonly Fact[], text: string) => {
  const at = facts.findIndex((fact) => fact.kind === "stdin" && fact.text.includes(text));
  const next = at < 0 ? undefined : facts[at + 1];
  return next?.kind === "settings" && next.pid === facts[at]?.pid ? next : undefined;
};

/** C20's settings conditions: each turn ran what the thread said when that turn started. */
export const settingsJudged = (
  facts: readonly Fact[],
  at: {
    readonly one: string;
    readonly two: string;
    readonly from: string;
    readonly to: string;
    readonly model: string;
  },
): (readonly [boolean, string])[] => {
  const first = settingsFor(facts, at.one);
  const used = settingsFor(facts, at.two);
  return [
    [first !== undefined && used !== undefined, "the harness recorded no settings for each turn"],
    [
      first?.reasoning === at.from,
      `the first turn ran level ${first?.reasoning ?? "?"}, not ${at.from}`,
    ],
    [used?.model === at.model, `the second turn ran model ${used?.model ?? "?"}, not ${at.model}`],
    [
      used?.reasoning === at.to,
      `the second turn ran level ${used?.reasoning ?? "?"}, not ${at.to}`,
    ],
  ];
};

// Names every harness spells the same on its wire; "off" is "none" on some.
const plain = (level: Level): boolean => level === "low" || level === "medium" || level === "high";

// One runner holds the conversation across both turns; a restart that resumes is not live.
export const reconf: Check = async (kit): Promise<Judged> => {
  if (kit.driver.capabilities.live_reconfigure !== true) {
    return notClaimed("the surface claims no live reconfigure");
  }
  // The thread starts on one offered level and changes to another; both must be offered.
  const levels = [...new Set(kit.driver.capabilities.reasoning)].sort(
    (x, y) => Number(plain(y)) - Number(plain(x)),
  );
  const [from, to] = levels;
  if (from === undefined || to === undefined) {
    return {
      verdict: "fail",
      detail: "live_reconfigure is claimed with fewer than two distinct reasoning levels",
    };
  }
  const bench = kit.bench("reconf", { modes: ["hold"] });
  const one = probe("reconf one");
  const thread = await startThread(kit, bench, { prompt: one, reasoning: from });
  const held = await waitForFile(bench.held, WAIT_MS);
  const record = required(await readRecord(bench.dir(thread)), "the thread record");
  // The runner stores the ref once it has read it, which may follow the held file.
  await waitForFile(join(bench.dir(thread), "session.json"), WAIT_MS);
  const before = await readSession(bench.dir(thread));
  const model = await otherModel(kit, bench, record.model);
  // Queued first, changed after: the turn must run what the thread says when it starts.
  const two = probe("reconf two");
  expectOk(await bench.client.thread_send({ thread, message: two, delivery: "follow_up" }), "send");
  expectOk(await bench.client.thread_set_model({ thread, model }), "set model");
  expectOk(await bench.client.thread_set_reasoning({ thread, level: to }), "set reasoning");
  bench.release();
  const second = required(await bench.result(thread, "t0002"), "the second turn");
  await bench.idle(thread);
  const settings = settingsJudged(bench.facts(), { one, two, from, to, model });
  const started = launches(bench.facts()).length;
  const after = await readSession(bench.dir(thread));
  return judge(
    [
      [held, "the harness never held the first turn"],
      [second.status === "success", `the second turn ended ${second.status}`],
      [started === 1, `${started} launches: the conversation was not kept across the change`],
      ...settings,
      [after !== undefined && after.id === before?.id, "the session ref changed"],
    ],
    `the second turn ran ${model} at ${to} in the conversation started at ${from}`,
  );
};
