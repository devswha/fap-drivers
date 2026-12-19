import type { Control } from "../core/requests/controls.ts";
import type { Requests } from "../core/requests/requests.ts";
import type {
  Driver,
  EncodedFrames,
  Env,
  HarnessEvent,
  Recorded,
  SessionRef,
  SteerOffer,
  ThreadContext,
  TurnInput,
  TurnOutcome,
} from "./contract.ts";

/** One parsed JSON object from the harness's output. */
export type Frame = Readonly<Record<string, unknown>>;

/** `argv` never holds the binary: the core puts the located one in front. */
export type PrintCommand = {
  readonly argv: readonly string[];
  readonly env: Env;
  readonly stdin: string | null;
};

export type RpcCommand = {
  readonly argv: readonly string[];
  readonly env: Env;
  /** Run instead of the thread's binary, such as a bundled bridge to a running server. */
  readonly program?: string;
};

export type Step<State> = readonly [State, readonly HarnessEvent[]];

// Everything a factory-built driver shares with a hand-written one, except `open`.
type Identity = Omit<Driver, "open">;

type Reducer<State> = {
  readonly reduce: (state: State, frame: Frame) => Step<State>;
  /** The session ref once the frames so far name one. */
  readonly session: (state: State) => SessionRef | undefined;
};

// One process per turn.
export type PrintSpec<State> = Identity &
  Reducer<State> & {
    readonly init: (turn: TurnInput) => State;
    /**
     * True once the frames hold the harness's last frame of a turn. With it, a turn whose runner
     * died after the harness had exited is finished from its raw.ndjson instead of ending `lost`.
     */
    readonly ended?: (state: State) => boolean;
    readonly command: (thread: ThreadContext, turn: TurnInput, ref?: SessionRef) => PrintCommand;
    readonly outcome: (
      state: State,
      exit_code: number | null,
      signal: string | null,
      stderr: string,
    ) => TurnOutcome;
  };

export type PromptAck = "active" | "queued" | { readonly rejected: string };
export type SteerAck = "applied" | "not_applied";

/** A request frame and the matcher for its reply; `undefined` means "not my reply". */
export type Exchange<Reply> = {
  readonly send: Frame;
  readonly ack?: (frame: Frame) => Reply | undefined;
};

export type Query = { readonly send: Frame; readonly match: (frame: Frame) => boolean };

export type Answered = {
  readonly reply: Frame;
  /** Said as a notice of the turn the frame arrives in, or else of the next turn. */
  readonly notice: string;
  /**
   * Matches the harness's receipt of the reply, when the harness waits until it reads that reply.
   * A child that is not ready yet and leaves it unread past the start deadline is stuck.
   */
  readonly receipt?: (frame: Frame) => boolean;
};

/**
 * Thrown by `opened` when the child cannot serve the thread: the turn ends `error` with this
 * message and `kind` as its `error_kind`.
 */
export class StartRefused extends Error {
  readonly kind: string;
  /** What the caller can do about it, as a refusal's `next_action` says. */
  readonly next_action: string | undefined;
  constructor(kind: string, message: string, next_action?: string) {
    super(message);
    this.name = "StartRefused";
    this.kind = kind;
    this.next_action = next_action;
  }
}

/** Sends the query `make` builds for a fresh request id and resolves with its reply. */
export type Ask = (make: (id: string) => Query) => Promise<Frame>;

/** Writes one frame the harness answers nothing to, such as a notification. */
export type Notify = (frame: Frame) => void;

/** What a peer is handed for its child's life. */
export type PeerIo = {
  readonly thread: ThreadContext;
  readonly ask: Ask;
  readonly notify: Notify;
  /** Says an event inside the running turn, or holds it for the next one. */
  readonly tell: (event: HarnessEvent) => void;
  /** Raises a request in the running turn; one raised between turns is cancelled at once. */
  readonly raise: Requests["raise"];
  /** The controls of each turn that are no answer to a request, such as an entity's cancel. */
  readonly controls: AsyncIterable<Control>;
  /** Aborted once the child is gone. */
  readonly ended: AbortSignal;
};

/**
 * The client side of a harness that asks its client for things and waits (files, terminals,
 * permissions): one per child, made before its ready probe, closed on every way the child ends.
 */
export type Peer = {
  /** The reply to a request frame of the harness, or undefined when the frame is none of its. */
  readonly serve: (frame: Frame) => Promise<Frame> | undefined;
  /** Reaps what the peer started. */
  readonly close: () => Promise<void>;
};

/** A claimed turn as the harness still knows it: finished, still running, or not at all. */
export type Recovered<State> =
  | { readonly kind: "finished"; readonly outcome: TurnOutcome }
  | { readonly kind: "running"; readonly state: State }
  | undefined;

// One process for the runner's lifetime. A reply matcher is registered before its frame is
// written, so a fast reply is never missed.
export type RpcSpec<State> = Identity &
  Reducer<State> & {
    readonly command: (thread: ThreadContext, ref?: SessionRef) => RpcCommand;
    /** A fresh child needs the parent paragraph even when its runner was reused. */
    readonly context_per_child?: true;
    /** Frames that carry encoded bytes, masked before they are stored (SpawnCommand.encoded). */
    readonly encoded?: EncodedFrames;
    /** `thread` is what the child is launched for, so the probe can declare what it serves. */
    readonly ready: (
      id: string,
      thread: ThreadContext,
    ) => {
      readonly probe?: Frame;
      /** True once ready; a string is the harness's refusal to start, which ends the child. */
      readonly read: (frame: Frame) => boolean | string;
    };
    /**
     * Asked once per child after its ready signal and before its first prompt, for a harness that
     * names its session only in a reply, or opens one by a request; the ref is stored when that
     * child's first turn starts. `thread` is what the child was launched with, its session included;
     * `peer` is the child's own, when the spec makes one.
     */
    readonly opened?: (
      ask: Ask,
      thread: ThreadContext,
      notify: Notify,
      peer: Peer | undefined,
      /** The frame `ready` read as the child's ready signal, such as the answer to its probe. */
      ready: Frame,
    ) => Promise<SessionRef | undefined>;
    /**
     * Run before the child is stopped by a close, while it still reads: ends the session the
     * harness keeps open, and withdraws what the host still waits on.
     */
    readonly closing?: (ask: Ask, notify: Notify, ref: SessionRef | undefined) => Promise<void>;
    /**
     * Asked before each prompt, for a turn the harness may not serve until it is asked what it
     * has: throws StartRefused to end the turn `error` before anything of it is sent.
     */
    readonly admit?: (turn: TurnInput, ask: Ask) => Promise<void>;
    readonly init: (turn: TurnInput, id: string, ref?: SessionRef) => State;
    /**
     * `ref` is the session the turn runs in, for a harness that names it in every request;
     * `state` is the turn's own, as `init` made it.
     */
    readonly prompt: (
      turn: TurnInput,
      id: string,
      ref: SessionRef | undefined,
      state: State,
    ) => Exchange<PromptAck>;
    /** Undefined declines the steer, so the core queues it; `state` is the running turn's. */
    readonly steer?: (
      message: Pick<SteerOffer, "id" | "text" | "content">,
      state: State,
    ) => Exchange<SteerAck> | undefined;
    /** Undefined while the harness cannot take the interrupt yet; it is asked again per frame. */
    readonly abort: (id: string, ref: SessionRef | undefined, state: State) => Frame | undefined;
    /** The harness takes model and reasoning with every turn, so a change keeps the child. */
    readonly live_reconfigure?: true;
    /**
     * Asks a new child, after `opened`, what became of a turn a dead runner claimed, from what that
     * runner recorded. A running turn is followed to its end; undefined ends it `lost`.
     */
    readonly recover?: (turn: TurnInput, recorded: Recorded, ask: Ask) => Promise<Recovered<State>>;
    /**
     * The answer to a frame the harness blocks on until a client answers it, such as an approval
     * dialog. A runner has no human to ask, so the reply is written as soon as the frame arrives.
     */
    readonly answer?: (frame: Frame) => Answered | undefined;
    /** Makes the child's peer, which answers what the harness asks of its client asynchronously. */
    readonly peer?: (io: PeerIo) => Peer;
    readonly settled: (state: State, frame: Frame) => boolean;
    /**
     * Whether the harness itself reports the turn stopped by an interrupt. With it, an interrupted
     * turn is reported as the harness ended it, and a refused or unconfirmed interrupt is never
     * taken for a stop; without it, an asked-for interrupt marks the turn interrupted, as before.
     */
    readonly stopped?: (state: State) => boolean;
    /** What the harness itself said went wrong in a turn whose child ended before it settled. */
    readonly lastError?: (state: State) => string | undefined;
    readonly finish: (state: State, ask: Ask) => Promise<TurnOutcome>;
  };
