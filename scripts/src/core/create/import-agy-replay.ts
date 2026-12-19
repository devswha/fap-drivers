import { cp, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import type { ChildHandle, HarnessEvent, SteerOffer, TurnIo } from "../../driver-kit/contract.ts";
import { kit } from "../../driver-kit/kit.ts";
import { driver as agyDriver } from "../../drivers/agy.ts";
import type { Control } from "../requests/controls.ts";
import { openEventLog } from "../events/events.ts";
import { narrate } from "../events/narrate.ts";
import { asText, readJson, writeJson } from "../disk/files.ts";
import type { SourceTurn } from "./import-agy-source.ts";
import { writeText } from "../redaction/publication.ts";
import { saveSession, type ThreadRecord } from "../thread-store/store.ts";
import { FINAL, turnFiles } from "../thread-store/turns.ts";

const none: AsyncIterable<SteerOffer> = {
  [Symbol.asyncIterator]: () => ({ next: () => Promise.resolve({ done: true, value: undefined }) }),
};

// The agy driver folds the recorded stdout exactly as it folded it live: its child is the file.
const replayIo = (turn: SourceTurn, emit: (event: HarnessEvent) => void): TurnIo => {
  const lines = turn.raw.split("\n").filter((line) => line.trim() !== "");
  const child: ChildHandle = {
    pid: 0,
    exited: Promise.resolve({ code: 0, signal: null }),
    stdin: undefined,
    lines: {
      [Symbol.asyncIterator]: async function* () {
        yield* lines;
      },
    },
    stderr: () => Promise.resolve(turn.stderr),
  };
  return {
    emit,
    recorded: () => Promise.resolve({ lines, stderr: turn.stderr, steps: [] }),
    // A replayed turn reaches no machine: it has no step to record.
    record: () => Promise.resolve(),
    session: () => undefined,
    spawn: () => child,
    interrupted: new AbortController().signal,
    interruptAnswered: () => Promise.resolve(),
    interruptTaken: () => undefined,
    steers: none,
    controls: (async function* (): AsyncGenerator<Control> {})(),
  };
};

// events.ndjson is what thread_read and every watch read, so it is written the way a runner
// writes it: turn_started, the folded events, then turn_ended from the turn's own result.
const writeEvents = async (dir: string, record: ThreadRecord, turns: readonly SourceTurn[]) => {
  const log = openEventLog(dir);
  const conversation = agyDriver(kit).open({
    thread: record.thread,
    binary: "agy",
    cwd: record.cwd,
    model: record.model,
    preset: record.permission_preset,
    add_dirs: record.add_dirs,
    extra_args: [],
    env: {},
    hide: [],
  });
  for (const turn of turns) {
    const model = turn.model ?? record.model;
    log.append(turn.id, { kind: "turn_started", model });
    const narrator = narrate(log, turn.id);
    const input = { turn_id: turn.id, message: turn.message, model };
    await conversation.run(input, replayIo(turn, narrator.emit));
    narrator.flush();
    const status = FINAL.find((candidate) => candidate === turn.result?.["status"]);
    if (turn.result === undefined || status === undefined) continue;
    const error = asText(turn.result["error"]);
    const response = asText(turn.result["response"]) ?? "";
    log.append(turn.id, {
      kind: "turn_ended",
      status,
      response,
      ...(error === undefined ? {} : { error }),
    });
  }
  await conversation.close();
};

/** Writes the whole thread into `stage`, thread.json last; the caller renames it into place. */
export const writeThread = async (
  source: string,
  stage: string,
  record: ThreadRecord,
  turns: readonly SourceTurn[],
): Promise<void> => {
  await rm(stage, { recursive: true, force: true });
  await mkdir(join(stage, "turns"), { recursive: true });
  for (const turn of turns) {
    const files = turnFiles(stage, turn.id);
    await mkdir(files.dir);
    await writeJson(files.request, {
      turn_id: turn.id,
      message: turn.message,
      model: turn.model ?? record.model,
      created_at: turn.created_at,
      ...(turn.summary === undefined ? {} : { summary: turn.summary }),
    });
    if (turn.result !== undefined) {
      const { agy_status, ...result } = turn.result;
      await writeJson(files.result, {
        ...result,
        ...(agy_status === undefined ? {} : { harness_status: agy_status }),
      });
    }
    if (turn.claim !== undefined) await writeJson(files.claim, turn.claim);
    await writeText(files.raw, turn.raw);
    await writeText(files.stderr, turn.stderr);
  }
  if (record.json_schema_path !== undefined) {
    await cp(join(source, "schema.json"), join(stage, "schema.json"));
  }
  if (record.handover_dir !== undefined) {
    await cp(join(source, "handover"), join(stage, "handover"), { recursive: true });
  }
  const conversation = asText(
    (await readJson(join(source, "conversation.json")))?.["conversation_id"],
  );
  if (conversation !== undefined) await saveSession(stage, { id: conversation });
  await writeEvents(stage, record, turns);
  await writeJson(join(stage, "thread.json"), record);
};
