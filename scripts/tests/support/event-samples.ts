import { join } from "node:path";
import type { EventBody, EventLog, VocabularyLine } from "../../src/core/events/events.ts";
import { isRecord, type Json } from "../../src/core/disk/files.ts";
import { TurnId } from "../../src/core/primitives/ids.ts";
import { narrate } from "../../src/core/events/narrate.ts";
import type { HarnessEvent } from "../../src/driver-kit/contract.ts";
import { reduce as fapReduce } from "../../src/driver-kit/fap-frames.ts";
import { reduce as omoReduce, START as OMO_START } from "../../src/driver-kit/omo-rpc-frames.ts";
import type { Frame } from "../../src/driver-kit/specs.ts";
import { reduce as claudeReduce } from "../../src/drivers/claude.ts";
import { reduce as codexReduce, turnState } from "../../src/drivers/codex-app/frames.ts";
import { reduce as ompReduce } from "../../src/drivers/omp.ts";
import { foldUpdate, newFold, updateOf } from "../../src/wire/acp/updates.ts";

// The event samples behind the mapping tables of references/fap-events.md section 12: one turn of
// each harness, played from its recording through that driver's own reader and the host's one
// writer (core/events/narrate.ts), and kept as the vocabulary 2 lines it writes. The terminal wire has
// no recording: its turn is the frames the terminal bridge (bridges/hc-terminal.ts) writes.

const WIRE = join(import.meta.dir, "..", "fixtures", "wire");
const TURN = TurnId("t0001");

export const SAMPLES = [
  "claude-sdk",
  "codex-app-server",
  "omp",
  "omo-rpc",
  "acp-gemini",
  "acp-opencode",
  "terminal",
] as const;
export type SampleName = (typeof SAMPLES)[number];

const recorded = async (name: string): Promise<Frame[]> =>
  (await Bun.file(join(WIRE, `${name}.ndjson`)).text())
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line): unknown => JSON.parse(line))
    .filter(isRecord);

const received = (frames: readonly Frame[]) => frames.filter((frame) => !isRecord(frame["__sent"]));

// What the one writer makes of a turn's events: its vocabulary 2 lines, without `v`.
const written = (events: readonly HarnessEvent[]): Json[] => {
  const lines: Json[] = [];
  const log: EventLog = {
    append: (_turn, body: EventBody | VocabularyLine) => {
      if ("v" in body) {
        const { v: _v, ...line } = body;
        lines.push(line);
      }
    },
    end: () => true,
  };
  const narrator = narrate(log, TURN);
  for (const event of events) narrator.emit(event);
  narrator.flush();
  return lines;
};

const folded = <S>(
  frames: readonly Frame[],
  start: S,
  step: (state: S, frame: Frame) => readonly [S, readonly HarnessEvent[]],
): HarnessEvent[] => {
  let state = start;
  const events: HarnessEvent[] = [];
  for (const frame of frames) {
    const [next, emitted] = step(state, frame);
    state = next;
    events.push(...emitted);
  }
  return events;
};

// The first recorded turn/start of the codex session, through the frames that end it.
const firstCodexTurn = (frames: readonly Frame[]): HarnessEvent[] => {
  const at = frames.findIndex(
    (frame) => isRecord(frame["__sent"]) && frame["__sent"]["method"] === "turn/start",
  );
  const sent = frames[at]?.["__sent"];
  const params = isRecord(sent) && isRecord(sent["params"]) ? sent["params"] : {};
  let state = turnState(String(isRecord(sent) ? sent["id"] : ""), String(params["threadId"]));
  const events: HarnessEvent[] = [];
  for (const frame of received(frames.slice(at + 1))) {
    const [next, emitted] = codexReduce(state, frame);
    state = next;
    events.push(...emitted);
    if (state.end !== undefined) break;
  }
  return events;
};

const acpTurn = (frames: readonly Frame[]): HarnessEvent[] => {
  const fold = newFold("t0001");
  return received(frames).flatMap((frame): HarnessEvent[] => {
    const update = updateOf(frame, undefined);
    return update === undefined ? [] : [{ type: "vocabulary", event: foldUpdate(update, fold) }];
  });
};

const BRIDGE_TURN: readonly Frame[] = [
  { type: "ack", id: "p1", status: "active" },
  { type: "session", id: "terminal-1" },
  { type: "assistant", text: "pong" },
  { type: "turn_ended", status: "success", response: "pong" },
];

/** One harness's turn as the host writes it in vocabulary 2. */
export const sample = async (name: SampleName): Promise<Json[]> => {
  switch (name) {
    case "claude-sdk":
      return written(
        folded(received(await recorded("claude-sdk-first")), { model: "default" }, claudeReduce),
      );
    case "codex-app-server":
      return written(firstCodexTurn(await recorded("codex-app-session")));
    case "omp":
      return written(
        folded(
          received(await recorded("omp-rpc-first")),
          { id: "p1", text: "", quiet: false, local: false, ended: false },
          ompReduce,
        ),
      );
    case "omo-rpc":
      return written(
        folded(received(await recorded("omo-rpc-first")), OMO_START, (state, frame) =>
          omoReduce(state, frame, undefined),
        ),
      );
    case "acp-gemini":
      return written(acpTurn(await recorded("gemini-acp-turn")));
    case "acp-opencode":
      return written(acpTurn(await recorded("opencode-acp-turn")));
    case "terminal":
      return written(
        folded(BRIDGE_TURN, { id: "p1", turn_id: "t0001", acked: false, text: "" }, fapReduce),
      );
    default:
      throw new Error(`no sample ${String(name)}`);
  }
};

/** Where a harness's committed sample is kept. */
export const sampleFile = (name: SampleName): string =>
  join(import.meta.dir, "..", "fixtures", "events", `${name}.ndjson`);
