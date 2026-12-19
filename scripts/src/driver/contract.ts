import type { Capabilities, Level, Preset } from "./capabilities.ts";
import type { PrintSpec, RpcSpec } from "./specs.ts";

export type { PrintSpec, RpcSpec } from "./specs.ts";

export const CONTRACT_VERSION = 1;

export type Env = Readonly<Record<string, string | undefined>>;

// What a driver may know about the machine it runs on. It never reads process.env itself, so a
// test or a remote caller decides what the driver sees.
export type Host = {
  readonly env: Env;
  readonly home: string;
  readonly which: (binary: string) => string | undefined;
  /** The state folder the caller resolved; the core always sets it, e.g. for a probe cache. */
  readonly state_dir?: string;
};

export type Model = {
  readonly id: string;
  readonly label?: string;
  readonly reasoning?: readonly Level[];
};

// omo and omp resume a session by its file, the other harnesses by its id.
export type SessionRef = { readonly id: string; readonly file?: string };

export type Usage = {
  readonly input_tokens: number;
  readonly output_tokens: number;
  readonly thinking_tokens: number;
  readonly cache_read_tokens: number;
  /** Only from a harness that reports what it wrote to its prompt cache. */
  readonly cache_write_tokens?: number;
  readonly total_tokens: number;
};

export type ThreadContext = {
  readonly thread: string;
  readonly binary: string;
  readonly cwd: string;
  readonly model: string;
  readonly reasoning?: Level;
  readonly preset: Preset;
  readonly add_dirs: readonly string[];
  readonly extra_args: readonly string[];
  readonly json_schema?: unknown;
  /** The file the schema was stored in, for a harness that takes it by path. */
  readonly json_schema_path?: string;
  readonly handover_dir?: string;
  /** The context rule of an `index` handover, handed over on every open and turn. */
  readonly context?: string;
  readonly session?: SessionRef;
  /** The device a `relay` thread runs on, as the driver's prepare resolved it. */
  readonly device?: string;
  readonly env: Env;
};

export type TurnInput = {
  readonly turn_id: string;
  readonly message: string;
  readonly model: string;
  readonly reasoning?: Level;
};

export type HarnessEvent =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "thinking"; readonly text: string }
  | {
      readonly type: "tool_start";
      readonly id: string;
      readonly name: string;
      readonly input?: unknown;
    }
  | {
      readonly type: "tool_end";
      readonly id: string;
      readonly output?: string;
      readonly failed?: boolean;
      /** A shell call's exit code, where the harness reports one (core/failures.ts reads it). */
      readonly exit_code?: number;
    }
  | { readonly type: "usage"; readonly usage: Usage; readonly cost_usd?: number }
  | { readonly type: "notice"; readonly text: string };

export type FinalStatus = "success" | "error" | "canceled" | "interrupted";

export type TurnOutcome = {
  readonly status: FinalStatus;
  readonly response: string;
  readonly session_ref?: SessionRef;
  readonly harness_status?: string;
  readonly error?: string;
  readonly structured_output?: unknown;
  readonly usage?: Usage;
  readonly cost_usd?: number;
  readonly duration_seconds?: number;
  readonly exit_code?: number;
};

export type Stdin =
  | { readonly kind: "ignore" }
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "pipe" };

/** A full command line: the binary first, then its arguments. */
export type SpawnCommand = {
  readonly argv: readonly string[];
  /**
   * `turn`: the child ends with the turn and writes stdout to the turn's raw.ndjson.
   * `conversation`: the child serves several turns and writes one log of its own, from which the
   * core copies each line read while a turn is open into that turn's raw.ndjson.
   */
  readonly scope: "turn" | "conversation";
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly stdin: Stdin;
};

export type ChildExit = { readonly code: number | null; readonly signal: string | null };

export type StdinWriter = {
  readonly write: (text: string) => void;
  readonly end: () => void;
};

// The core owns the process: its group, its lock entry and the signal escalation. The child
// writes stdout to a file and `lines` tails that file, so a runner that dies loses nothing.
export type ChildHandle = {
  readonly pid: number;
  readonly exited: Promise<ChildExit>;
  /** Present only when the command asked for `stdin: { kind: "pipe" }`. */
  readonly stdin: StdinWriter | undefined;
  readonly lines: AsyncIterable<string>;
  readonly stderr: () => Promise<string>;
};

export type SteerOffer = {
  readonly id: string;
  readonly text: string;
  /** The harness took the message into the running turn. */
  readonly ack: () => void;
  /** The harness declined it; the core queues it as the next turn. */
  readonly refuse: () => void;
  /** The harness may or may not have taken it: never offered again, its receipt says uncertain. */
  readonly unknown: () => void;
};

/** What a turn's harness left on disk: its stdout lines (raw.ndjson) and its stderr. */
export type Recorded = { readonly lines: readonly string[]; readonly stderr: string };

export type TurnIo = {
  readonly emit: (event: HarnessEvent) => void;
  /** Reads what the harness wrote for this turn so far; a recovery finishes a turn from it. */
  readonly recorded: () => Promise<Recorded>;
  /** Persists the session ref the moment the harness reports it, not at the outcome. */
  readonly session: (ref: SessionRef) => void;
  readonly spawn: (command: SpawnCommand) => ChildHandle;
  /** Aborted when an interrupt is asked; after `interruptAnswered` it is a fresh signal. */
  readonly interrupted: AbortSignal;
  /**
   * Publishes the harness's interrupt answer independently of collection. Only true ends the turn.
   */
  readonly interruptAnswered: (answer: InterruptAnswer) => Promise<void>;
  /**
   * Says the harness's own command carries this turn's interrupts (a relay session): from then
   * on the core never ends the turn's processes for one, and the driver answers each with
   * interruptAnswered or the turn's end.
   */
  readonly interruptTaken: () => void;
  readonly steers: AsyncIterable<SteerOffer>;
};

export type InterruptAnswer =
  | { readonly interrupted: true }
  | { readonly interrupted: false; readonly error?: string };

export type Conversation = {
  readonly run: (turn: TurnInput, io: TurnIo) => Promise<TurnOutcome>;
  readonly close: () => Promise<void>;
  /**
   * Finishes a turn a dead runner claimed. Without it, or when it answers undefined because the
   * record is not enough, such a turn ends `lost`.
   */
  readonly recover?: (turn: TurnInput, io: TurnIo) => Promise<TurnOutcome | undefined>;
};

export type CreateParams = {
  /** A relay roster observation already made by the SDK for this create. */
  readonly relay_device?: { readonly id: string; readonly online: boolean; readonly self: boolean };
  readonly cwd: string;
  readonly model?: string;
  readonly reasoning?: Level;
  readonly preset: Preset;
  readonly add_dirs: readonly string[];
  readonly extra_args: readonly string[];
  /** The machine a `relay` harness runs the thread on. */
  readonly device?: string;
  /** The binary the thread will run: the caller's `bins` entry, else what `locate` found. */
  readonly binary?: string;
};

export type Prepared = {
  /** False when the cwd names a folder on the harness's side, not on this machine. */
  readonly cwd_local: boolean;
  /** What `device` resolved to (a relay's device id); the thread stores this one. */
  readonly device?: string;
  /** The model the harness itself defaults to, read when the create named none. */
  readonly model?: string;
};

export type Reconfigure =
  | { readonly kind: "model"; readonly model: string }
  | { readonly kind: "reasoning"; readonly level: Level };

export type Account = {
  readonly signed_in: boolean;
  /** How it is signed in, in the harness's words: "api_key", "oauth", "chatgpt", "gateway"... Never a secret. */
  readonly kind?: string;
  readonly detail?: string;
};

export type Usable =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string; readonly next_action?: string };

/** What a surface may know about the calling client. */
export type ClientFacts = {
  /** True when the client was made with connect({ env }). */
  readonly env_given: boolean;
};

// One way of running a harness. A driver lists its surfaces in order; thread_create takes the
// first usable one, records its id on the thread, and every later call uses that one.
export type Surface = {
  /** `^[a-z][a-z0-9-]{1,31}$`, unique inside its driver. */
  readonly id: string;
  readonly label: string;
  readonly capabilities: Capabilities;
  /**
   * The surface attaches to a server other clients share. A client made with connect({ env }) can
   * never run its turns (a runner starts with the sending client's env, which that server never
   * sees), and the runner's own child is only a bridge, so a cut turn is recovered from the server.
   */
  readonly shared_server?: true;
  /** The binary or package this surface needs on that machine; undefined when it is absent. */
  readonly locate: (host: Host) => string | undefined;
  /** A cheap check that costs no turn (a socket exists, a package loads). Absent means usable when located. */
  readonly usable?: (host: Host, binary: string, client: ClientFacts) => Promise<Usable>;
  readonly models?: (host: Host, binary: string) => Promise<readonly Model[]>;
  /** Sign-in state without a turn. Present exactly when capabilities.account is true. */
  readonly account?: (host: Host, binary: string) => Promise<Account>;
  /** Copies the source thread's conversation; present exactly when capabilities.fork is true. */
  readonly fork?: (source: ThreadContext, host: Host) => Promise<SessionRef>;
  readonly open: (thread: ThreadContext) => Conversation;
  readonly prepare?: (params: CreateParams, host: Host) => Promise<Prepared>;
  readonly interrupt_idle?: (thread: ThreadContext, host: Host) => Promise<boolean | void>;
  readonly close_thread?: (thread: ThreadContext, host: Host) => Promise<void>;
  readonly reconfigure?: (thread: ThreadContext, change: Reconfigure, host: Host) => Promise<void>;
};

export type Driver = {
  readonly id: string;
  readonly contract_version: typeof CONTRACT_VERSION;
  readonly label: string;
  readonly capabilities: Capabilities;
  readonly default_model?: string;
  /** Names the core drops from the child environment; a trailing `*` matches a prefix. */
  readonly scrub_env?: readonly string[];
  /**
   * False when the agent does not run as the runner's child (a terminal agent reached through a
   * bridge), so values handed in connect({ env }) could reach only the bridge, never the agent.
   */
  readonly env_to_agent?: false;
  readonly locate: (host: Host) => string | undefined;
  /** Lists the models `binary` (the thread's or the caller's harness binary) can run. */
  readonly models?: (host: Host, binary: string) => Promise<readonly Model[]>;
  readonly open: (thread: ThreadContext) => Conversation;
  /** This driver's stop targets a shared session, not the turn the runner claimed. */
  readonly interrupt_scope?: "session";
  /** Checks create parameters before anything is written; refuses by throwing a Refusal. */
  readonly prepare?: (params: CreateParams, host: Host) => Promise<Prepared>;
  /**
   * Called by thread_interrupt naming no turn when no runner lives: stops a turn the harness runs
   * outside any turn of this thread, and says whether one stopped.
   */
  readonly interrupt_idle?: (thread: ThreadContext, host: Host) => Promise<boolean | void>;
  /** Called by thread_close when no runner lives, and after a close. */
  readonly close_thread?: (thread: ThreadContext, host: Host) => Promise<void>;
  /** Applies a model or reasoning change to a live session, or refuses by throwing. */
  readonly reconfigure?: (thread: ThreadContext, change: Reconfigure, host: Host) => Promise<void>;
  /**
   * Ordered: the first usable one wins at create. A driver without it is one surface with id
   * "default" made from the driver's own fields, so every existing driver file loads unchanged.
   */
  readonly surfaces?: readonly Surface[];
};

// Handed to every driver file, so an external driver imports nothing and its sha256 covers all
// of its code.
export type DriverKit = {
  readonly printDriver: <State>(spec: PrintSpec<State>) => Driver;
  readonly rpcDriver: <State>(spec: RpcSpec<State>) => Driver;
};

export type DriverFactory = (kit: DriverKit) => Driver;
