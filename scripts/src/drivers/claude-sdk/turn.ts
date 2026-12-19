import type {
  ChildHandle,
  Conversation,
  HarnessEvent,
  SessionRef,
  ThreadContext,
  TurnInput,
  TurnIo,
  TurnOutcome,
} from "../../driver-kit/contract.ts";
import type { Frame } from "../../driver-kit/specs.ts";
import { applyFrame, launchContext, parseFrame } from "../../driver-kit/frames.ts";
import { asText, isRecord } from "../../core/disk/files.ts";
import { toolAnswerer } from "./approve.ts";
import type { ClaudeSdk, SdkQuery } from "./load.ts";
import { effortOf, sdkOptions } from "./options.ts";
import { inputStream, userMessage } from "./prompt.ts";
import { turnCost, type CostMeter } from "./cost.ts";
import { cutShort, namedBy, steerBook, type SteerBook } from "./steers.ts";
import { adaptChild, spawnCommand } from "./spawn.ts";
import { outcome, reduce, type Claude } from "../claude.ts";

// claude.ts lists this surface, so its reducer is read when a turn runs, not at load.
const sessionOf = (state: Claude): SessionRef | undefined =>
  state.session === undefined ? undefined : { id: state.session };

type Turn = { state: Claude; ref: SessionRef | undefined };

const UNFINISHED_STEER =
  "Claude Code ended before the steer that ran after the first answer finished";

const fresh = (model: string, ref: SessionRef | undefined): Turn => ({ state: { model }, ref });

type Live = {
  readonly query: SdkQuery;
  readonly frames: AsyncIterator<unknown>;
  readonly input: ReturnType<typeof inputStream>;
  readonly child: () => ChildHandle | undefined;
  model: string;
  reasoning: TurnInput["reasoning"];
  /** The process cost the last result reported; a new process starts at nothing spent. */
  readonly meter: CostMeter;
};

export type SdkSource = { readonly sdk: () => Promise<ClaudeSdk>; readonly executable?: string };

const failed = (error: string, aborted: boolean): TurnOutcome => ({
  status: aborted ? "interrupted" : "error",
  response: "",
  ...(aborted ? {} : { error }),
});

// One query per runner. Each turn writes its message and reads frames until its `result`. A steer
// goes in at priority "next", which Claude Code folds into the running turn between tool rounds;
// it is acked when a frame names its uuid. One still unnamed at the result is either cancelled
// (confirmed, so the core runs it as the next turn) or already started, and then its run is read
// into this turn: a message is delivered exactly once.
export const openSdkConversation = (thread: ThreadContext, source: SdkSource): Conversation => {
  const spec = { reduce, session: sessionOf };
  let ref: SessionRef | undefined = thread.session;
  let live: Live | undefined;
  let io: TurnIo | undefined;
  const emit = (event: HarnessEvent): void => io?.emit(event);

  const start = async (input: TurnInput): Promise<Live> => {
    const sdk = await source.sdk();
    const stream = inputStream();
    let child: ChildHandle | undefined;
    const options = sdkOptions(launchContext(thread, ref, input), ref, source.executable);
    const query = sdk.query({
      prompt: stream.messages,
      options: {
        ...options,
        canUseTool: toolAnswerer(thread.preset, emit),
        spawnClaudeCodeProcess: (spawn) => {
          if (io === undefined) throw new Error("claude started outside a turn");
          child = io.spawn(spawnCommand(spawn, thread.cwd));
          return adaptChild(child, spawn.signal);
        },
      },
    });
    return {
      query,
      frames: query[Symbol.asyncIterator](),
      input: stream,
      child: () => child,
      model: input.model,
      reasoning: input.reasoning,
      // A resumed session's process may report what the session cost before; a new one starts at 0.
      meter: { total: ref === undefined ? 0 : undefined },
    };
  };

  const reconfigure = async (current: Live, input: TurnInput): Promise<void> => {
    if (current.model !== input.model) await current.query.setModel(input.model);
    current.model = input.model;
    if (current.reasoning !== input.reasoning) {
      await current.query.applyFlagSettings({ effortLevel: effortOf(input.reasoning) ?? null });
    }
    current.reasoning = input.reasoning;
  };

  // The stream ended. A steer whose run it cut short makes the turn an error: its first answer
  // is not the answer to everything the turn was sent.
  const ended = async (current: Live, turn: Turn, book: SteerBook, turnIo: TurnIo) => {
    live = undefined;
    const stderr = (await current.child()?.stderr()) ?? "";
    const cut = book.unfinished() && !turnIo.interrupted.aborted;
    return {
      ...outcome(turn.state, null, null, stderr),
      ...(cut ? { status: "error" as const, error: UNFINISHED_STEER } : {}),
      ...(turnIo.interrupted.aborted ? { status: "interrupted" as const } : {}),
    };
  };

  const turnOn = async (current: Live, input: TurnInput, turnIo: TurnIo): Promise<TurnOutcome> => {
    const turn = fresh(input.model, ref);
    const book = steerBook(current.query, turnIo);
    const charge = turnCost(current.meter);
    let open = true;
    void (async () => {
      for await (const offer of turnIo.steers) {
        const uuid = open ? book.take(offer) : undefined;
        if (uuid === undefined) offer.refuse();
        else current.input.push(userMessage(offer.text, uuid, "next"));
      }
    })().catch((error: unknown) => {
      turnIo.emit({ type: "notice", text: `steer forwarding failed: ${String(error)}` });
    });
    const stop = (): void => {
      void current.query.interrupt().catch(() => undefined);
    };
    turnIo.interrupted.addEventListener("abort", stop, { once: true });
    try {
      // Loading the SDK or applying a setting can take a while; an interrupt meanwhile sends nothing.
      if (turnIo.interrupted.aborted) return { status: "interrupted", response: "" };
      current.input.push(userMessage(input.message, crypto.randomUUID()));
      for (;;) {
        const next = await current.frames.next();
        if (next.done === true) return await ended(current, turn, book, turnIo);
        if (!isRecord(next.value)) continue;
        const frame = charge(next.value);
        if (frame["type"] === "command_lifecycle" && frame["state"] === "started") {
          book.started(asText(frame["command_uuid"]));
        }
        applyFrame(spec, turn, frame, turnIo);
        if (frame["type"] !== "result") continue;
        if (await book.settle(namedBy(frame))) break;
      }
      return {
        ...outcome(turn.state, null, null, ""),
        ...(turnIo.interrupted.aborted ? { status: "interrupted" } : {}),
        ...(turn.ref === undefined ? {} : { session_ref: turn.ref }),
      };
    } finally {
      open = false;
      ref = turn.ref;
      turnIo.interrupted.removeEventListener("abort", stop);
    }
  };

  const run = async (input: TurnInput, turnIo: TurnIo): Promise<TurnOutcome> => {
    io = turnIo;
    try {
      if (turnIo.interrupted.aborted) return { status: "interrupted", response: "" };
      live ??= await start(input);
      await reconfigure(live, input);
      return await turnOn(live, input, turnIo);
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      return failed(error.message, turnIo.interrupted.aborted);
    } finally {
      io = undefined;
    }
  };

  return {
    run,
    recover: async (input, turnIo) => {
      const turn = fresh(input.model, ref);
      // A dead runner's process total is unknown, so only per-result costs are charged.
      const charge = turnCost({ total: undefined });
      const quiet: TurnIo = { ...turnIo, emit: () => undefined };
      const frames: Frame[] = [];
      for (const line of (await turnIo.recorded()).lines) {
        const frame = parseFrame(line);
        if (frame !== undefined) frames.push(frame);
      }
      for (const frame of frames) applyFrame(spec, turn, charge(frame), quiet);
      if (turn.state.result === undefined || cutShort(frames)) return undefined;
      ref = turn.ref;
      const { exit_code: _unobserved, ...recovered } = outcome(turn.state, 0, null, "");
      return { ...recovered, ...(ref === undefined ? {} : { session_ref: ref }) };
    },
    close: async () => {
      const ending = live;
      live = undefined;
      if (ending === undefined) return;
      ending.input.end();
      ending.query.close();
      await ending.child()?.exited;
    },
  };
};
