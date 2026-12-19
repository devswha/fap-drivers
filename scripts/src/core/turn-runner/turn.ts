import { existsSync } from "node:fs";
import { hiddenValues } from "../env-secrets/mcp-servers.ts";

import type {
  Recorded,
  SessionRef,
  SteerOffer,
  TurnInput,
  TurnIo,
  TurnOutcome,
} from "../../driver-kit/contract.ts";
import { runChecks } from "../checks/checks.ts";

import { childEnv } from "../env-secrets/env.ts";
import { turnRefusal } from "../env-secrets/env-check.ts";
import { persistenceWarning } from "../primitives/result.ts";
import { narrate } from "../events/narrate.ts";
import { writeJson } from "../disk/files.ts";
import { openControls, type Control, type Controls } from "../requests/controls.ts";
import { openInbox, type Inbox } from "./inbox.ts";
import { runnerHolds, spawnFor } from "./lifetime.ts";
import { recordSessionAlias } from "../subagents/lineage.ts";
import { appendStep, readSteps } from "./steps.ts";
import { unsafeSession } from "../redaction/publication.ts";
import { forgetSession, saveSession } from "../thread-store/store.ts";
import type { Prompt } from "../content/content.ts";
import { firstMessage, SESSION_LOST, withFirstHeader } from "./first-message.ts";
import { withSchema } from "../content/structured.ts";
import { rescanOf } from "../disk/tail.ts";
import { finishTurn, turnFiles, type TurnResult } from "../thread-store/turns.ts";
import type { TurnId } from "../primitives/ids.ts";
import { openSubagents, routed } from "../subagents/subagents.ts";
import { prompted, resultOf, type Ended, type TurnJob } from "./turn-result.ts";
import { maskText } from "../redaction/redact.ts";
import { armInterrupt } from "./turn-interrupt.ts";

// A spec file's env values never reach a turn's stored error (code-yeongyu/fap-drivers#18).
const withHiddenError = (outcome: Ended, values: readonly string[]): Ended =>
  outcome.error === undefined || values.length === 0
    ? outcome
    : { ...outcome, error: maskText(values, outcome.error) };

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

async function* empty<T>(): AsyncGenerator<T> {}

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
export const runTurn = async (job: TurnJob, recover?: Step): Promise<void> => {
  const { lifetime, request } = job;
  // A live_reconfigure surface takes the thread's settings as they are when the turn starts, so a
  // change made while the turn waited reaches it; any other surface runs what was queued.
  const model =
    lifetime.driver.capabilities.live_reconfigure === true ? job.record.model : request.model;
  const turn_id = request.turn_id;
  const narrator = narrate(lifetime.log, turn_id);
  const finish = async (outcome: Ended): Promise<void> => {
    // A session the agent no longer has is forgotten, so the next turn opens a new one; an adopted
    // session is never replaced unasked (code-yeongyu/fap-drivers#9).
    if (outcome.error_kind === SESSION_LOST && job.record.adopt !== true)
      await forgetSession(lifetime.threadDir);
    const masked = withHiddenError(outcome, Object.values(lifetime.driver.hidden_env ?? {}));
    const result = await withChecks(job, resultOf(job, masked, narrator));
    await finishTurn(lifetime.threadDir, result, hiddenValues(lifetime.handed));
    const { status, response, error } = masked;
    lifetime.log.append(turn_id, {
      kind: "turn_ended",
      status,
      response,
      ...(error === undefined ? {} : { error }),
    });
  };
  lifetime.log.append(turn_id, { kind: "turn_started", model });
  if (existsSync(turnFiles(lifetime.threadDir, turn_id).interrupt)) {
    // A recovering runner cannot tell whether its predecessor already dispatched.
    await finish({
      status: "interrupted",
      response: "",
      ...(recover === undefined && { undispatched: true }),
    });
    return;
  }
  // Opened by the first reader: only a driver whose harness raises requests reads its controls.
  let controls: Controls | undefined;
  let acceptingControls = true;
  const posted: AsyncIterable<Control> = {
    [Symbol.asyncIterator]: () => {
      if (!acceptingControls) return empty<Control>();
      return (controls ??= openControls({
        threadDir: lifetime.threadDir,
        turn: turn_id,
        rescan_ms: rescanOf(lifetime.env),
      })).items[Symbol.asyncIterator]();
    },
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
      .then(() => recordSessionAlias(lifetime.threadDir, ref.id, lifetime.machine));
  };
  let stopPublished = false;
  let outcome: Ended;
  let inbox: Inbox | undefined;
  const interrupt = armInterrupt(job);
  try {
    inbox = openSteers(job);
    lifetime.turn = turn_id;
    const io: TurnIo = {
      emit: routed(
        (lifetime.subagents ??= openSubagents(job.record, lifetime.threadDir, lifetime.machine)),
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
          const stopped = { status: "interrupted", response: "" } as const;
          const files = turnFiles(lifetime.threadDir, turn_id);
          const result = resultOf(job, stopped, narrator);
          // A terminal control receipt is also a recoverable result, independent of the slot.
          const warning = await persistenceWarning(() => writeJson(files.stopped, result));
          if (warning) await finishTurn(lifetime.threadDir, { ...result, warning });
          else await persistenceWarning(() => finishTurn(lifetime.threadDir, result));
          stopPublished = true;
          lifetime.log.append(turn_id, { kind: "turn_ended", ...stopped });
          return;
        }
        await interrupt.answered(answer);
      },
      interruptTaken: interrupt.taken,
      steers: inbox?.steers ?? empty<SteerOffer>(),
      controls: posted,
    };
    // The skills line and, after a lost session, a notice: what the first message an agent really
    // receives must carry (first-message.ts).
    const first = await firstMessage(lifetime.threadDir, job.record, turn_id);
    if (first.session_replaced)
      narrator.emit({
        type: "notice",
        text: "The agent no longer had this thread's session; this turn runs in a new session, with the thread's context sent again.",
      });
    const sent: Prompt = {
      message: request.message,
      ...(request.content === undefined ? {} : { content: request.content }),
    };
    const asked = first.resend ? withFirstHeader(job.record, sent) : sent;
    const input: TurnInput = {
      turn_id,
      ...(prompted(job) ? withSchema(asked, job.json_schema) : asked),
      model,
      ...(job.record.reasoning === undefined ? {} : { reasoning: job.record.reasoning }),
      ...(job.record.config === undefined ? {} : { config: job.record.config }),
    };
    outcome = await attempt(recover ?? job.conversation.run, input, io);
  } finally {
    // The interrupt's and the inbox's watches and the inbox's bell end with the turn, however the
    // step ended.
    acceptingControls = false;
    lifetime.turn = undefined;
    try {
      await interrupt.disarm();
    } finally {
      try {
        await inbox?.close();
      } finally {
        await controls?.close();
      }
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
