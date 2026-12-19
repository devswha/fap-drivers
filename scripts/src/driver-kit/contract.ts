import type { ContentBlock } from "../core/content/content.ts";
import type { McpServer } from "../core/env-secrets/mcp-servers.ts";
import type { ThreadPrompt } from "../core/content/system-prompt.ts";
import type { Level, Preset } from "./capabilities.ts";
import type { VocabularyBody } from "../core/events/vocabulary.ts";
import type { Control } from "../core/requests/controls.ts";

export type { PrintSpec, RpcSpec } from "./specs.ts";

export const CONTRACT_VERSION = 1;

export type Env = Readonly<Record<string, string | undefined>>;

// What a driver may know about the machine it runs on. It never reads process.env itself, so a
// test or a remote caller decides what the driver sees.
export type Host = {
  readonly env: Env;
  /** Only for an agent request. Helpers and shared probes always use `env`. */
  readonly agent_env?: Env;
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

// omo and omp resume a session by its file, the other harnesses by its id. `fork` marks the ref of
// a fork made at launch: it names the source's session, the first launch forks that session with
// the harness's own fork flag, and the frames of that launch name the copy, which replaces it.
export type SessionRef = {
  readonly id: string;
  readonly file?: string;
  readonly fork?: true;
  /** An ACP session's cumulative cost in USD as the agent last reported it: the next turn's baseline. */
  readonly cost_usd?: number;
};

export type Usage = {
  readonly input_tokens: number;
  readonly output_tokens: number;
  readonly thinking_tokens: number;
  readonly cache_read_tokens: number;
  /** Only from a harness that reports what it wrote to its prompt cache. */
  readonly cache_write_tokens?: number;
  readonly total_tokens: number;
};

/**
 * Who answers a request the harness raises (core/requests/requests.ts): the preset at once, a caller within
 * `answer_ms` before the preset does, or only a caller (`wait`).
 */
export type RequestsSetting = "preset" | "wait" | { readonly answer_ms: number };

/** The creating client: its name and version, and what it can draw as ACP marks it (`_meta` kept). */
export type CreatingClient = {
  readonly name?: string;
  readonly version?: string;
  readonly capabilities?: Readonly<Record<string, unknown>>;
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
  /** The thread's own folder in the state dir, where a driver may keep its agent's log. */
  readonly thread_dir?: string;
  /** The context rule of an `index` handover, handed over on every open and turn. */
  readonly context?: string;
  readonly session?: SessionRef;
  /** The device a `relay` thread runs on, as the driver's prepare resolved it. */
  readonly device?: string;
  /** Absent: the preset answers every request at once. */
  readonly requests?: RequestsSetting;
  /** The agent's own config options the caller set (thread_config_set), by option id. */
  readonly config?: ConfigValues;
  /** The client that created the thread, as thread_create({ client }) named it. */
  readonly client?: CreatingClient;
  /** A name a caller gave the thread (thread_create, thread_rename) its agent has not been told yet. */
  readonly title?: string;
  /** The thread adopted the agent's own session and its history is not in the log yet. */
  readonly adopt?: true;
  /** The thread was created on the agent's own session: it is never replaced unasked (code-yeongyu/fap-drivers#9). */
  readonly adopted?: true;
  /**
   * The MCP servers a session open sends, their secrets in place (core/env-secrets/mcp-servers.ts), or the
   * handed names of the secrets this process was not given, which no session opens without.
   */
  readonly mcp?:
    | { readonly servers: readonly McpServer[] }
    | { readonly missing: readonly string[] };
  /** The instructions a session open gives the agent. */
  readonly system_prompt?: ThreadPrompt;
  readonly env: Env;
  /**
   * The values the runner was handed, which nothing it stores may hold: what the host itself
   * writes encoded, such as a terminal's output, is masked with them before it is encoded.
   */
  readonly hide: readonly string[];
};

export type TurnInput = {
  readonly turn_id: string;
  /** The text of the turn; with `content`, the text of its blocks, for a harness that reads only text. */
  readonly message: string;
  /** The blocks the caller sent, each of a type the surface takes (`capabilities.content`). */
  readonly content?: readonly ContentBlock[];
  readonly model: string;
  readonly reasoning?: Level;
  /** The config values the thread holds now; a change starts a child that applies them. */
  readonly config?: ConfigValues;
};

/** Values of an agent's config options, by option id: a select's value id or a boolean. */
export type ConfigValues = Readonly<Record<string, string | boolean>>;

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
      /** A shell call's exit code, where the harness reports one (core/thread-store/failures.ts reads it). */
      readonly exit_code?: number;
    }
  | { readonly type: "usage"; readonly usage: Usage; readonly cost_usd?: number }
  | { readonly type: "notice"; readonly text: string }
  /**
   * An event of the entity vocabulary (core/events/vocabulary.ts), told as the harness's own wire says it.
   * The core writes it whole and derives today's lines from it, as it derives it from those above.
   */
  | {
      readonly type: "vocabulary";
      readonly event: VocabularyBody;
      /**
       * History the harness replays (an adopted session's): written as is, never narrated into the
       * turn it arrives in, so no line of today's vocabulary and nothing in the turn's failures.
       */
      readonly replayed?: true;
      /** The harness's own id of the subagent that said it: the event is the child's, not the turn's. */
      readonly subagent?: string;
    };

export type FinalStatus = "success" | "error" | "canceled" | "interrupted";

export type TurnOutcome = {
  /** Known to have been interrupted before the prompt was sent. */
  readonly undispatched?: true;
  readonly status: FinalStatus;
  readonly response: string;
  readonly session_ref?: SessionRef;
  readonly harness_status?: string;
  readonly error?: string;
  /** What kind of failure an `error` turn was, where the host knows: `acp_version_changed`... */
  readonly error_kind?: string;
  /** What the caller can do about an `error` turn, where the host knows. */
  readonly next_action?: string;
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
  /**
   * For a child whose stdout frames carry bytes in an encoding no text masker reads (base64): made
   * once per child with the values to hide, it rewrites each whole masked line with those values
   * hidden inside the encoded bytes too, before the line is stored or read.
   */
  readonly encoded?: EncodedFrames;
};

/** Made with the values to hide, once per child: the rewriting of that child's stdout. */
export type EncodedFrames = (hide: readonly string[]) => EncodedStream;

export type EncodedStream = {
  /** One whole stdout line, rewritten; it may come back as several lines. */
  readonly line: (line: string) => string;
  /** A new turn's prompt is being sent: what the last turn still holds goes out before the next line. */
  readonly turn: () => void;
  /** The driver ended the turn: the lines for what is still held, or "". */
  readonly flush: () => string;
  /** The child's output ended: the lines for what is still held, or "". */
  readonly end: () => string;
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
  /** Present when the child's stdout is rewritten (SpawnCommand.encoded): a new turn begins. */
  readonly turn?: () => void;
  /**
   * Present with `turn`: the turn ended, so what the rewriting still holds is written now; resolves
   * with how many lines `lines` will have yielded once those are among them.
   */
  readonly flush?: () => Promise<number>;
};

export type SteerOffer = {
  readonly id: string;
  readonly text: string;
  /** The blocks the steer was sent as; `text` holds their text. */
  readonly content?: readonly ContentBlock[];
  /** The harness took the message into the running turn. */
  readonly ack: () => void;
  /** The harness declined it; the core queues it as the next turn. */
  readonly refuse: () => void;
  /** The harness may or may not have taken it: never offered again, its receipt says uncertain. */
  readonly unknown: () => void;
};

/** What a turn's harness left on disk: its stdout lines (raw.ndjson) and its stderr. */
/**
 * One step of a turn as the runner recorded it: its key before the call (`intent`), the typed
 * answer after it (`answer`). A step whose call may reach another machine is recorded so, and a
 * recovery reads this record, never a child's output.
 */
export type StepRecord =
  | {
      readonly phase: "intent";
      readonly step: string;
      readonly key: string;
      /** For a send: the id of the session's newest transcript item before it, its turn's floor. */
      readonly after?: string;
      /**
       * For a send: how many user items of the session's newest tail already carried its text
       * before it; only more than that many proves the send's own item arrived.
       */
      readonly matches?: number;
      /** For a send: the transcript source the pre-send read came from (omo's read `source`). */
      readonly source?: string;
      /** For a send: the read that count came from: omo's window, or threads.messages. */
      readonly reach?: "window" | "messages";
    }
  | {
      readonly phase: "answer";
      readonly step: string;
      readonly key: string;
      readonly answer: unknown;
    };

/**
 * What a turn left on disk: its harness's stdout lines (raw.ndjson), its stderr, and the steps
 * its driver recorded (steps.ndjson).
 */
export type Recorded = {
  readonly lines: readonly string[];
  readonly stderr: string;
  readonly steps: readonly StepRecord[];
};

export type TurnIo = {
  readonly emit: (event: HarnessEvent) => void;
  /** Reads what the harness wrote for this turn so far; a recovery finishes a turn from it. */
  readonly recorded: () => Promise<Recorded>;
  /** Records one step of this turn; resolves once the record is on disk. */
  readonly record: (entry: StepRecord) => Promise<void>;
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
  /** What callers post to this turn (core/requests/controls.ts); each is settled once by its reader. */
  readonly controls: AsyncIterable<Control>;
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

export type {
  Reconfigure,
  Account,
  Usable,
  Probe,
  AgentSessions,
  LoginAnswer,
  ClientFacts,
  Surface,
  Driver,
  DriverKit,
  DriverFactory,
} from "./surface-contract.ts";
