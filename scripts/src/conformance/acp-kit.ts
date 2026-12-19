import { isRecord, type Json } from "../core/files.ts";
import { parseLine } from "../core/events.ts";
import type { AcpVersion } from "../wire/acp/capabilities.ts";
import type { Bench } from "./bench.ts";
import { expectOk, type Check, type Judged, type Kit } from "./clause.ts";
import type { Fact, Mode } from "./protocol.ts";

// What the ACP wire clauses share: a bench of the ACP stand-in set up by FAKE_ACP
// (tests/support/fake-acp.ts), the frames the host sent it, its surface row, and its capabilities
// in each version's own place.

export const acpBench = (kit: Kit, part: string, fake: Json, modes: readonly Mode[] = []) =>
  kit.bench(part, { env: { FAKE_ACP: JSON.stringify(fake) }, modes });

/** Every frame the host sent the agent, in order. */
export const sentFrames = (facts: readonly Fact[]): Json[] =>
  facts.flatMap((fact) => {
    if (fact.kind !== "stdin") return [];
    const frame = parseLine(fact.text);
    return frame === undefined ? [] : [frame];
  });

export const calls = (facts: readonly Fact[], method: string): Json[] =>
  sentFrames(facts).filter((frame) => frame["method"] === method);

export const paramsOf = (frame: Json | undefined): Json =>
  isRecord(frame?.["params"]) ? frame["params"] : {};

/** The host's reply to the agent's request `id`. */
export const replyOf = (facts: readonly Fact[], id: string): Json | undefined =>
  sentFrames(facts).find((frame) => frame["id"] === id && frame["method"] === undefined);

export const resultOf = (frame: Json | undefined): Json =>
  isRecord(frame?.["result"]) ? frame["result"] : {};

export const errorCodeOf = (frame: Json | undefined): unknown =>
  isRecord(frame?.["error"]) ? frame["error"]["code"] : undefined;

export const surfaceRow = async (bench: Bench, harness: string, surface: string) => {
  const listed = expectOk(await bench.client.harnesses({ refresh: true }), "harnesses");
  const row = listed.harnesses.find((each) => each.id === harness);
  return row?.surfaces?.find((each) => each.id === surface);
};

export const RESUMABLE_V1 = { loadSession: true, sessionCapabilities: { resume: {}, close: {} } };
export const RESUMABLE_V2 = { session: {} };

/** The surface under test speaks ACP v2. */
export const onV2 = (kit: Kit): boolean => kit.surface?.id === "acp-v2";
export const versionOf = (kit: Kit): AcpVersion => (onV2(kit) ? "v2" : "v1");
export const surfaceOf = (kit: Kit): string => kit.surface?.id ?? "acp-v1";
export const resumable = (kit: Kit) => (onV2(kit) ? RESUMABLE_V2 : RESUMABLE_V1);
/** Prompt capabilities for every block type, in the version's own place. */
export const prompting = (kit: Kit, prompt: Json): Json =>
  onV2(kit) ? { session: { prompt } } : { ...RESUMABLE_V1, promptCapabilities: prompt };

/** One clause made of parts that each judge one row: the first failing part is the clause's. */
export const parts =
  (...checks: readonly Check[]): Check =>
  async (kit) => {
    const judged: Judged[] = [];
    for (const check of checks) {
      const one = await check(kit);
      if (one.verdict !== "pass") return one;
      judged.push(one);
    }
    return { verdict: "pass", detail: judged.map((one) => one.detail).join("; ") };
  };
