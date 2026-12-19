import type { Capabilities, Level } from "./capabilities.ts";
import type { PrintSpec, RpcSpec } from "./specs.ts";
import type {
  Host,
  Model,
  SessionRef,
  ThreadContext,
  Conversation,
  CreateParams,
  Prepared,
} from "./contract.ts";
import type { CONTRACT_VERSION } from "./contract.ts";

// What a harness offers the host: its surfaces, each with what it can do and the hooks that do
// it, and the driver that lists them. contract.ts re-exports all of it.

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
  | {
      readonly ok: false;
      readonly reason: string;
      readonly next_action?: string;
      /** For `probe_failed`: what the agent itself said, with colour codes removed. */
      readonly probe_error?: string;
    };

/**
 * What a surface learned from its agent without a turn (S6): the capabilities it really offers on
 * that binary, and, for an ACP agent, what its `initialize` answered (shown in harnesses()).
 */
export type Probe = {
  readonly capabilities: Capabilities;
  readonly acp?: Readonly<Record<string, unknown>>;
};

/** One page of an agent's own sessions (Surface.sessions), each in FAP's names. */
export type AgentSessions = {
  readonly sessions: readonly Readonly<Record<string, unknown>>[];
  readonly next_cursor?: string;
};

/**
 * A sign-in (Surface.login): done by the agent itself, or, for a method a person runs in a terminal,
 * the command and environment to run on that machine, the names that change program lookup or
 * loading flagged. Nothing runs for a terminal method.
 */
export type LoginAnswer =
  | { readonly method_type: "agent"; readonly method_id: string; readonly signed_in: true }
  | {
      readonly method_type: "terminal";
      readonly method_id: string;
      readonly argv: readonly string[];
      readonly env: Readonly<Record<string, string>>;
      readonly flagged?: readonly string[];
    };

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
  /**
   * Asks the agent what it offers, once per binary (kept under the state folder). Its capabilities
   * replace `capabilities` in harnesses() and for a thread created on it, which keeps them.
   */
  readonly probe?: (host: Host, binary: string, refresh: boolean) => Promise<Probe>;
  /** The agent's own sessions, a page at a time (S6); refuses when the agent cannot list them. */
  readonly sessions?: (
    host: Host,
    binary: string,
    page: { readonly cwd?: string; readonly cursor?: string },
  ) => Promise<AgentSessions>;
  /** Deletes one of the agent's own sessions (S6). */
  readonly delete_session?: (host: Host, binary: string, session_id: string) => Promise<void>;
  /** Signs the agent in on this machine (S6); `method_id` defaults to the agent's first method. */
  readonly login?: (host: Host, binary: string, method_id?: string) => Promise<LoginAnswer>;
  /** Signs the agent out on this machine (S6). */
  readonly logout?: (host: Host, binary: string) => Promise<void>;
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
  /** Keep the selected config home across runner restarts when it differs from HOME. */
  readonly uses_config_home?: boolean;
  readonly id: string;
  readonly contract_version: typeof CONTRACT_VERSION;
  readonly label: string;
  readonly capabilities: Capabilities;
  readonly default_model?: string;
  /** Names the core drops from the child environment; a trailing `*` matches a prefix. */
  readonly scrub_env?: readonly string[];
  /**
   * A spec file's own `env` (code-yeongyu/fap-drivers#18): its values are masked in what the agent writes to stderr, in a
   * turn's error and in a failed probe's `probe_error`, as the FAP docs ask of a host.
   */
  readonly hidden_env?: Readonly<Record<string, string>>;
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
  /** Local home for built-in drivers that read per-machine settings. */
  readonly home?: string;
  readonly printDriver: <State>(spec: PrintSpec<State>) => Driver;
  readonly rpcDriver: <State>(spec: RpcSpec<State>) => Driver;
};

export type DriverFactory = (kit: DriverKit) => Driver;
