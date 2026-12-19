import { existsSync } from "node:fs";
import { dirname } from "node:path";
import { waitForFile } from "../core/disk/files.ts";
import { TurnId } from "../core/primitives/ids.ts";
import { readResult, readTurns, turnFiles } from "../core/thread-store/turns.ts";
import { gone, until, WAIT_MS } from "./waits.ts";
import {
  judge,
  notClaimed,
  probe,
  required,
  startThread,
  type Check,
  type Judged,
} from "./clause.ts";
import { KIT_USAGE, LAST_BLOCK, type Fact } from "./protocol.ts";

// C09-C12: structured output, usage, the ready signal and when a result may be written.

const SCHEMA = {
  type: "object",
  properties: { block: { type: "number" } },
  required: ["block"],
  additionalProperties: false,
} as const;

const T1 = TurnId("t0001");

export const json: Check = async (kit) => {
  const good = kit.bench("json", { modes: ["two_json"] });
  const valid = await startThread(kit, good, { prompt: probe("json"), json_schema: SCHEMA });
  const last = required(await good.result(valid, "t0001"), "the two-block turn");
  const bad = kit.bench("bad-json", { modes: ["bad_json"] });
  const invalid = await startThread(kit, bad, { prompt: probe("bad json"), json_schema: SCHEMA });
  const broken = required(await bad.result(invalid, "t0001"), "the invalid-block turn");
  return judge(
    [
      [last.status === "success", `the two-block turn ended ${last.status}`],
      [
        Bun.deepEquals(last.structured_output, LAST_BLOCK),
        `the structured output is ${JSON.stringify(last.structured_output)}, not the last block`,
      ],
      [broken.structured_output === undefined, "an invalid last block produced structured output"],
      [
        broken.status === "error" || broken.structured_error !== undefined,
        "an invalid last block is not reported as an error",
      ],
    ],
    "the last block wins and an invalid one is an error",
  );
};

export const usage: Check = async (kit) => {
  const claimed = kit.driver.capabilities.usage;
  if (claimed === "none") return notClaimed("the driver reports no usage");
  const bench = kit.bench("usage");
  const thread = await startThread(kit, bench, { prompt: probe("usage") });
  const result = required(await bench.result(thread, "t0001"), "the turn");
  const counted = result.usage;
  const tokens =
    counted === undefined
      ? undefined
      : {
          input_tokens: counted.input_tokens,
          output_tokens: counted.output_tokens,
          thinking_tokens: counted.thinking_tokens,
          cache_read_tokens: counted.cache_read_tokens,
          total_tokens: counted.total_tokens,
        };
  return judge(
    [
      [counted !== undefined, "the result carries no usage"],
      [
        Bun.deepEquals(tokens, KIT_USAGE),
        `the token counts are ${JSON.stringify(tokens)}, not the fake's ${JSON.stringify(KIT_USAGE)}`,
      ],
      [
        claimed !== "tokens+cost" || typeof result.cost_usd === "number",
        "the driver claims cost and the result carries none",
      ],
    ],
    `usage ${JSON.stringify(counted)}`,
  );
};

export const ready: Check = async (kit) => {
  const bench = kit.bench("ready");
  const prompt = probe("ready");
  const thread = await startThread(kit, bench, { prompt });
  required(await bench.result(thread, "t0001"), "the turn");
  const facts = bench.facts();
  if (!facts.some((fact) => fact.kind === "ready")) {
    return notClaimed("the harness has no ready signal");
  }
  const sent = facts.findIndex((fact) => fact.kind === "stdin" && fact.text.includes(prompt));
  const pid = facts[sent]?.pid;
  const signalled = facts.findIndex((fact) => fact.kind === "ready" && fact.pid === pid);
  return judge(
    [
      [sent >= 0, "the prompt never reached the harness"],
      [signalled >= 0 && signalled < sent, "the prompt was written before the ready signal"],
    ],
    "the prompt followed the ready signal",
  );
};

// A harness that answers queries after its turn holds that reply until the kit has looked: a
// result already written then was not waiting for the reply.
/** What C12 saw, in the order it saw it. */
export type EndSeen = {
  readonly written: boolean;
  readonly sent: boolean;
  /** A finish reply was held when the kit first looked, before or with the result. */
  readonly held_first: boolean;
  /** The result was already there when the kit first looked. */
  readonly result_first: boolean;
  /** A finish reply was held once the result was there: before the runner settled, or first. */
  readonly held: boolean;
  /** The harness process was gone when the result was first seen. */
  readonly exited: boolean;
  /** The process the prompt reached is known, so `exited` was observed, not assumed. */
  readonly pid_known: boolean;
  /** The harness recorded a request after its settled turn. */
  readonly asked: boolean;
  readonly status: string | undefined;
};

export const judgeEnd = (seen: EndSeen): Judged => {
  const early = seen.held && (!seen.held_first || seen.result_first);
  const live = seen.sent && seen.pid_known && !seen.exited;
  if (live && !seen.held && !seen.asked && seen.written && seen.status === "success") {
    return notClaimed("the driver asks nothing after the settled turn");
  }
  return judge(
    [
      [seen.written, "no result was written within the wait"],
      [seen.sent, "the prompt never reached the harness"],
      [!early, "the result was written before the harness answered its finish query"],
      [
        seen.exited || seen.held,
        "the result was written while the harness ran and before any finish query",
      ],
      [seen.status === "success", `the turn ended ${seen.status ?? "never"}`],
    ],
    seen.held ? "the result followed the finish replies" : "the result followed the harness's exit",
  );
};

export const end: Check = async (kit) => {
  const bench = kit.bench("end", { modes: ["hold_reply"] });
  const prompt = probe("end");
  const thread = await startThread(kit, bench, { prompt });
  const files = turnFiles(bench.dir(thread), T1);
  const heldNow = () => existsSync(bench.reply_held);
  const appeared = () => Promise.resolve(existsSync(files.result) || heldNow());
  await until(appeared, [dirname(bench.reply_held), files.dir]);
  const held_first = heldNow();
  const result_first = existsSync(files.result);
  const sentAt = (facts: readonly Fact[]) =>
    facts.findIndex((fact) => fact.kind === "stdin" && fact.text.includes(prompt));
  const pid = bench.facts()[sentAt(bench.facts())]?.pid;
  const exited = pid !== undefined && (await gone(pid));
  // The result came first from a harness still running: either a finish query follows it (held
  // now, so the result was early) or the runner settles without one. No time decides it.
  const settles = async () => heldNow() || !(await readTurns(bench.dir(thread))).live;
  if (!held_first && !exited) await until(settles, [dirname(bench.reply_held), bench.dir(thread)]);
  const held = heldNow();
  bench.release();
  const written = await waitForFile(files.result, WAIT_MS);
  const facts = bench.facts();
  return judgeEnd({
    written,
    sent: sentAt(facts) >= 0,
    held_first,
    result_first,
    held,
    exited,
    pid_known: pid !== undefined,
    asked: facts.some((fact) => fact.kind === "query"),
    status: (await readResult(bench.dir(thread), T1))?.status,
  });
};
