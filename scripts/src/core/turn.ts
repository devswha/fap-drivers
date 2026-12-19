import { existsSync } from "node:fs";
import { hiddenValues } from "./mcp-servers.ts";
import { rm } from "node:fs/promises";
import type {
  InterruptAnswer,
  Recorded,
  SessionRef,
  SteerOffer,
  TurnInput,
  TurnIo,
  TurnOutcome,
} from "../driver/contract.ts";
import { runChecks } from "./checks.ts";
import { signalGroup } from "./child.ts";
import { childEnv } from "./env.ts";
import { turnRefusal } from "./env-check.ts";
import { persistenceWarning } from "./result.ts";
import { narrate } from "./narrate.ts";
import { now, writeJson } from "./files.ts";
import { openControls, type Control, type Controls } from "./controls.ts";
import { openInbox, type Inbox } from "./inbox.ts";
import { runnerHolds, spawnFor } from "./lifetime.ts";
import { recordSessionAlias } from "./lineage.ts";
import { appendStep, readSteps } from "./steps.ts";
import { unsafeSession } from "./publication.ts";
import { saveSession } from "./store.ts";
import { withSchema } from "./structured.ts";
import { rescanOf, watchPaths } from "./tail.ts";
import { finishTurn, turnFiles, type TurnResult } from "./turns.ts";
import type { TurnId } from "./ids.ts";
import { openSubagents, routed } from "./subagents.ts";
import { prompted, resultOf, type Ended, type TurnJob } from "./turn-result.ts";

export type { TurnJob } from "./turn-result.ts";

/** A step answers undefined when it cannot tell how the turn ended: the turn is then `lost`. */
type Step = (input: TurnInput, io: TurnIo) => Promise<TurnOutcome | undefined>;

const LOST: Ended = { status: "lost", response: "" };

const readRecorded = async (threadDir: string, turn: TurnId): Promise<Recorded> => {
  const files = turnFiles(threadDir, turn);
  const read = async (path: string): Promise<string> => {
    const file = Bun.file(path);
    return (await file.exists()) ? file.text() : "";
  };
  const [raw, stderr, steps] = await Promise.all([
    read(files.raw),
    read(files.stderr),
    readSteps(files.steps),
  ]);
  return { lines: raw.split("\n").filter((line) => line !== ""), stderr, steps };
};

async function* noSteers(): AsyncGenerator<SteerOffer> {}

// The marker is checked when the watch is armed and on every change of the turn folder, so an
// interrupt that lands right after the spawn is never missed. The group is killed when the
// harness has not ended the turn within the grace period.
// An interrupt the harness answered without ending the turn is written for its interrupter, its
// marker removed and its escalation dropped; the next interrupt aborts a fresh signal.
const armInterrupt = (job: TurnJob) => {
  const { lifetime } = job;
  const files = turnFiles(lifetime.threadDir, job.request.turn_id);
  const marker = files.interrupt;
  const changes = watchPaths([files.dir]);
  let controller = new AbortController();
  let escalation: ReturnType<typeof setTimeout> | undefined;
  let watching = true;
  // A driver that takes the turn's interrupts answers each itself: no escalation is ever armed.
  let owned = false;
  const fire = (): void => {
    if (controller.signal.aborted || !existsSync(marker)) return;
    controller.abort();
    if (owned) return;
    escalation = setTimeout(() => {
      for (const child of lifetime.children) signalGroup(child.pid, "SIGKILL");
    }, lifetime.killAfterMs);
  };
  const loop = async (): Promise<void> => {
    for (;;) {
      if (!watching) return;
      fire();
      await changes.next();
    }
  };
  const looping = loop();
  return {
    signal: (): AbortSignal => controller.signal,
    taken: (): void => {
      owned = true;
      clearTimeout(escalation);
    },
    answered: async (answer: InterruptAnswer): Promise<void> => {
      clearTimeout(escalation);
      await writeJson(files.interrupt_answer, { ...answer, at: now() });
      await rm(marker, { force: true });
      controller = new AbortController();
    },
    check: fire,
    disarm: async (): Promise<void> => {
      watching = false;
      changes.close();
      clearTimeout(escalation);
      await looping;
    },
  };
};

// The runner, not the child, runs the thread's checks once the turn ended, whatever its status;
// the receipts sit beside that status and never change it.
const withChecks = async (job: TurnJob, result: TurnResult): Promise<TurnResult> => {
  const specs = job.record.checks;
  if (specs === undefined) return result;
  const { threadDir, env, checks: boundary } = job.lifetime;
  return { ...result, checks: await runChecks(specs, { threadDir, env: childEnv(env), boundary }) };
};

const openSteers = (job: TurnJob): Inbox | undefined =>
  job.lifetime.driver.capabilities.steer
    ? openInbox({
        threadDir: job.lifetime.threadDir,
        target: job.request.turn_id,
        model: job.record.model,
        accepts: (check) =>
          turnRefusal(check, runnerHolds(job.lifetime), job.lifetime.conversationEnv ?? {}) ===
          undefined,
        onApplied: (steer_id) => {
          job.lifetime.log.append(job.request.turn_id, { kind: "steered", steer_id });
        },
        rescan_ms: rescanOf(job.lifetime.env),
      })
    : undefined;

// The driver's own failure (a throw from its code, a binary that does not start) ends the turn
// as an error with its message, never the runner.
const attempt = async (step: Step, input: TurnInput, io: TurnIo): Promise<Ended> => {
  try {
    return (await step(input, io)) ?? LOST;
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    return { status: "error", response: "", error: error.message };
  }
};

/** Runs one claimed turn (or recovers one) and writes its result and events. */
export const runTurn = async (job: TurnJob, step: Step): Promise<void> => {
  const { lifetime, request } = job;
  // A live_reconfigure surface takes the thread's settings as they are when the turn starts, so a
  // change made while the turn waited reaches it; any other surface runs what was queued.
  const model =
    lifetime.driver.capabilities.live_reconfigure === true ? job.record.model : request.model;
  const turn_id = request.turn_id;
  const narrator = narrate(lifetime.log, turn_id);
  const finish = async (outcome: Ended): Promise<void> => {
    const result = await withChecks(job, resultOf(job, outcome, narrator));
    await finishTurn(lifetime.threadDir, result, hiddenValues(lifetime.handed));
    const { status, response, error } = outcome;
    lifetime.log.append(turn_id, {
      kind: "turn_ended",
      status,
      response,
      ...(error === undefined ? {} : { error }),
    });
  };
  lifetime.log.append(turn_id, { kind: "turn_started", model });
  if (existsSync(turnFiles(lifetime.threadDir, turn_id).interrupt)) {
    await finish({ status: "interrupted", response: "" });
    return;
  }
  const interrupt = armInterrupt(job);
  const inbox = openSteers(job);
  // Opened by the first reader: only a driver whose harness raises requests reads its controls.
  let controls: Controls | undefined;
  const posted: AsyncIterable<Control> = {
    [Symbol.asyncIterator]: () =>
      (controls ??= openControls({
        threadDir: lifetime.threadDir,
        turn: turn_id,
        rescan_ms: rescanOf(lifetime.env),
      })).items[Symbol.asyncIterator](),
  };
  let sessions: Promise<void> = Promise.resolve();
  // A session ref is stored, named in the lineage and handed back on a resume: one holding a
  // handed value is none of these, and its turn fails naming the variable (a masked ref would
  // resume another session).
  let unsafe: string | undefined;
  const saveRef = (ref: SessionRef): void => {
    const possible = unsafeSession(ref, lifetime.handed);
    if (possible !== undefined) {
      unsafe =
        possible.length > 0
          ? `a hidden handed value (${possible.join(", ")})`
          : "a hidden handed value";
      lifetime.sessionUnsafe = true;
      return;
    }
    sessions = sessions
      .then(() => saveSession(lifetime.threadDir, ref))
      .then(() => recordSessionAlias(lifetime.threadDir, ref.id));
  };
  lifetime.turn = turn_id;
  const io: TurnIo = {
    emit: routed(
      (lifetime.subagents ??= openSubagents(job.record, lifetime.threadDir)),
      narrator.emit,
      turn_id,
    ),
    recorded: () => readRecorded(lifetime.threadDir, turn_id),
    record: (entry) => appendStep(turnFiles(lifetime.threadDir, turn_id).steps, entry),
    session: saveRef,
    spawn: (command) => {
      const child = spawnFor(lifetime, command, turn_id, request.env);
      interrupt.check();
      return child;
    },
    get interrupted() {
      return interrupt.signal();
    },
    interruptAnswered: async (answer) => {
      // A confirmed stop is terminal even if the local collector is still draining its step.
      if (answer.interrupted) {
        lifetime.subagents?.onParentInterrupt(narrator.emit);
        narrator.flush();
        const outcome = { status: "interrupted", response: "" } as const;
        const files = turnFiles(lifetime.threadDir, turn_id);
        const result = resultOf(job, outcome, narrator);
        // A terminal control receipt is also a recoverable result, independent of the slot.
        const warning = await persistenceWarning(() => writeJson(files.stopped, result));
        if (warning) await finishTurn(lifetime.threadDir, { ...result, warning });
        else await persistenceWarning(() => finishTurn(lifetime.threadDir, result));
        stopPublished = true;
        lifetime.log.append(turn_id, { kind: "turn_ended", ...outcome });
        return;
      }
      await interrupt.answered(answer);
    },
    interruptTaken: interrupt.taken,
    steers: inbox?.steers ?? noSteers(),
    controls: posted,
  };
  const asked = {
    message: request.message,
    ...(request.content === undefined ? {} : { content: request.content }),
  };
  const input: TurnInput = {
    turn_id,
    ...(prompted(job) ? withSchema(asked, job.json_schema) : asked),
    model,
    ...(job.record.reasoning === undefined ? {} : { reasoning: job.record.reasoning }),
    ...(job.record.config === undefined ? {} : { config: job.record.config }),
  };
  let stopPublished = false;
  let outcome: Ended;
  try {
    outcome = await attempt(step, input, io);
  } finally {
    // The interrupt's and the inbox's watches and the inbox's bell end with the turn, however the
    // step ended.
    lifetime.turn = undefined;
    try {
      await interrupt.disarm();
    } finally {
      await inbox?.close();
      await controls?.close();
    }
  }
  if (!stopPublished && outcome.status === "interrupted") {
    lifetime.subagents?.onParentInterrupt(narrator.emit);
  }
  narrator.flush();
  if (outcome.session_ref !== undefined) saveRef(outcome.session_ref);
  await sessions;
  if (!stopPublished)
    await finish(
      unsafe === undefined
        ? outcome
        : {
            status: "error",
            response: outcome.response,
            error: `session_ref_handed: the harness named its session with ${unsafe}, so it is neither stored nor resumed.`,
          },
    );
};
