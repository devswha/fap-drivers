import type { CreateMachine } from "../../device/create-machine.ts";
import type { ThreadTools } from "../../device/tools-port.ts";
import { homedir } from "node:os";
import { basename, delimiter, join, resolve } from "node:path";
import type { Driver, Env, Host, Probe } from "../../driver-kit/contract.ts";
import type { PipeProvider } from "../../link/pipe.ts";
import type { ClientScope } from "../../link/scope.ts";
import { dropped } from "./child-env.ts";
import { Refusal } from "../primitives/result.ts";
import { onlyStrings, overlapKeys } from "../redaction/secret-parts.ts";
import { hostSetting, isHostName } from "../primitives/host-names.ts";
import { stateFolder } from "./folders.ts";

/** The clock a steer's deadline is read from and its receipt is waited on (receipts.ts). */
export type SteerClock = {
  readonly now: () => number;
  readonly waitFor: (path: string, ms: number) => Promise<boolean>;
};

export type ConnectOptions = {
  /** Where threads are kept. Default: `$FAP_DRIVERS_STATE`, else `~/.local/state/fap-drivers`. */
  readonly state_dir?: string;
  /** The caller's workspace: new threads run here and only its threads are visible by default. */
  readonly workspace?: string;
  /** A harness binary per driver id, ahead of what the driver locates itself. */
  readonly bins?: Readonly<Record<string, string>>;
  /** Folders whose skills are handed over. Default: `$FAP_DRIVERS_SKILL_ROOTS`, else omo's roots. */
  readonly skill_roots?: readonly string[];
  /** Where omo keeps per-project memory. Default: `$FAP_DRIVERS_MEMORY_ROOT`, else `~/.omo/memory/agents`. */
  readonly memory_root?: string;
  readonly home?: string;
  readonly env?: Env;
  readonly secrets?: Readonly<Record<string, string>>;
  /**
   * What a calling machine handed over (the device CLI's `--envelope`): handed on to the runners
   * of this client as it is, even where a value equals this process's own.
   */
  readonly handed_env?: Readonly<Record<string, string>>;
  readonly handed_secrets?: Readonly<Record<string, string>>;
  /**
   * The caller's thread tools (an eval cell's `tool` object). With them an `omo` thread is
   * created and driven through those tools; without them it goes through the `omo` CLI.
   */
  readonly tools?: ThreadTools;
  /**
   * Routes to other machines the caller brings (link/pipe.ts `PipeProvider`). For a device they
   * are asked in order, before links.json and ssh, and the first that answers a pipe carries every
   * call of this client there.
   */
  readonly pipes?: readonly PipeProvider[];
  /**
   * Environment names this caller and every other machine it calls must hold the same values for:
   * before a machine's first call, `lane_env_check` compares them there by salted hash (that
   * machine must list them in its FAP_DRIVERS_ENV_CHECK_NAMES), and a refusal answers every call
   * on it. Off when absent; never checked against this machine.
   */
  readonly check_env?: readonly string[];
};

export type Settings = {
  /** Internal to the local borrowTerminal entry point. Never parsed from a call. */
  readonly borrowTerminal?: (dir: string) => void;
  readonly createPlace?: CreateMachine;
  readonly received?: "bare" | "exact";
  /** A locally kept record selected on a named machine, separate from the submitted key arguments. */
  readonly selected?: { readonly asked: string; readonly id: string };
  readonly stateDir: string;
  /** The state folder is the default one, so this client's first call may move it (folder-move.ts). */
  readonly movesFolders?: boolean;
  readonly workspace: string;
  readonly skillRoots: readonly string[];
  readonly memoryRoot: string;
  readonly home: string;
  readonly bins: Readonly<Record<string, string>>;
  /** Environment for helpers; caller additions for the turn live in `given`. */
  readonly env: Env;
  /** The client was made with connect({ env }): a surface never sends that env to a shared server. */
  readonly env_given: boolean;
  /**
   * What the caller set apart in `connect({ env })` from this process's environment at connect
   * (a different value, or ""), or what a calling machine handed over.
   */
  readonly given: Readonly<Record<string, string>>;
  readonly secrets_given: Readonly<Record<string, string>>;
  readonly duplicate_secrets: readonly string[];
  /**
   * Names the caller set to something other than a string (an entry read whole from a vault): in
   * neither `env` nor `given`, and refused by name at admission (handed.ts), never echoed.
   */
  readonly not_strings: readonly string[];
  /**
   * The secrets of a thread's MCP servers for this call, under the names thread_create minted
   * (core/env-secrets/mcp-servers.ts): handed over like `given`, and never a name a caller may hand itself.
   */
  readonly mcp_handed?: Readonly<Record<string, string>>;
  readonly tools?: ThreadTools;
  /** The pipes the caller passed to connect(), fixed at connect (link/select.ts asks them). */
  readonly pipes?: readonly PipeProvider[];
  /** connect({ check_env }), fixed at connect. */
  readonly checkEnv?: readonly string[];
  /** The client connect() made with these settings: what its close() stops (link/scope.ts). */
  readonly client?: ClientScope;
  /** The clock a steer's deadline is read from; the system clock unless a test moves its own. */
  readonly steerClock?: SteerClock;
};

/** Settings of a client connected with the caller's thread tools. */
export type ToolsSettings = Settings & { readonly tools: ThreadTools };

const omoSkillRoots = (home: string, env: Env): string[] => {
  const roots = [join(home, ".omo", "skills"), join(home, ".agents", "skills")];
  const runtime = env["OMO_PACKAGE_DIR"] ?? env["SENPI_PACKAGE_DIR"];
  if (runtime === undefined) return roots;
  return [
    ...roots,
    join(runtime, "plugin", "skills"),
    join(runtime, "node_modules", "@code-yeongyu", "senpi-codemode", "src", "skill"),
  ];
};

// Taken once, at connect: a value this process sets later neither hands a name over nor takes
// one back. An empty value is handed over as one; a name already empty here changes nothing.
const setApart = (env: Env): Record<string, string> => {
  const given: Record<string, string> = Object.create(null);
  for (const [key, value] of Object.entries(env)) {
    if (typeof value === "string" && process.env[key] !== value) given[key] = value;
  }
  return given;
};

// The types say string, but a JavaScript caller (or a calling machine's envelope) can hand anything.
const notStrings = (...maps: readonly (Env | undefined)[]): string[] => [
  ...new Set(
    maps.flatMap((map) =>
      Object.entries(map ?? {})
        .filter(([, value]) => value !== undefined && typeof value !== "string")
        .map(([name]) => name),
    ),
  ),
];

export const resolveSettings = (options: ConnectOptions = {}): Settings => {
  // Fixed at connect: a copy, so a later change of the caller's map changes nothing.
  const given =
    options.handed_env === undefined
      ? setApart(options.env ?? {})
      : onlyStrings(options.handed_env);
  const secrets_given = onlyStrings(options.handed_secrets ?? options.secrets);
  const duplicate_secrets = overlapKeys(
    options.handed_env ?? options.env,
    options.handed_secrets ?? options.secrets,
  );
  const env: Env = Object.fromEntries(
    Object.entries(options.env ?? process.env).filter(
      ([name, value]) =>
        typeof value === "string" &&
        value !== "" &&
        ((!Object.hasOwn(given, name) && !Object.hasOwn(secrets_given, name)) ||
          describesMachine(name)),
    ),
  );
  // A caller's env names its home; the process's own home would reach this machine's real state.
  const home = options.home ?? (env["HOME"] || homedir());
  const listed = hostSetting(env, "FAP_DRIVERS_SKILL_ROOTS")
    ?.split(delimiter)
    .filter((root) => root !== "");
  const namedState = options.state_dir ?? hostSetting(env, "FAP_DRIVERS_STATE");
  return {
    stateDir: resolve(namedState ?? stateFolder(home)),
    movesFolders: namedState === undefined,
    workspace: resolve(
      options.workspace ??
        hostSetting(env, "FAP_DRIVERS_WORKSPACE") ??
        env["PI_SESSION_CWD"] ??
        process.cwd(),
    ),
    skillRoots: options.skill_roots ?? listed ?? omoSkillRoots(home, env),
    memoryRoot:
      options.memory_root ??
      hostSetting(env, "FAP_DRIVERS_MEMORY_ROOT") ??
      join(home, ".omo", "memory", "agents"),
    home,
    bins: options.bins ?? {},
    env,
    env_given: options.env !== undefined || options.secrets !== undefined,
    given,
    secrets_given,
    duplicate_secrets,
    not_strings: notStrings(
      options.env,
      options.handed_env,
      options.secrets,
      options.handed_secrets,
    ).sort(),
    ...(options.tools === undefined ? {} : { tools: options.tools }),
    ...(options.pipes === undefined ? {} : { pipes: [...options.pipes] }),
    ...(options.check_env === undefined || options.check_env.length === 0
      ? {}
      : { checkEnv: [...options.check_env] }),
  };
};

// Names that describe the machine a process runs on, or this SDK's and omo's own session there,
// which another machine has its own of: this SDK's settings (FAP_DRIVERS_*), the omo session's
// identity and runtime. Every other name is handed over, or refused (RESERVED_PREFIXES).
const MACHINE_NAMES = [
  "PATH",
  "HOME",
  "PWD",
  "OLDPWD",
  "SHLVL",
  "_",
  "TMPDIR",
  "USER",
  "LOGNAME",
  "SHELL",
  "HC_TERMINAL_ID",
  "HC_SOCKET",
  "PI_SESSION_ID",
  "PI_SESSION_FILE",
  "PI_SESSION_CWD",
  "OMO_PACKAGE_DIR",
  "SENPI_PACKAGE_DIR",
  "OMO_SDK_ROOT",
  "OMO_CODING_AGENT_DIR",
];

const describesMachine = (key: string): boolean => MACHINE_NAMES.includes(key) || isHostName(key);

// omo's own namespaces: an omo child loses them (its driver scrubs them), so any other name of
// these a caller hands over is refused rather than withheld.
const RESERVED_PREFIXES = ["OMO_", "PI_", "SENPI_"];

const isReserved = (key: string): boolean =>
  !describesMachine(key) && RESERVED_PREFIXES.some((prefix) => key.startsWith(prefix));

/** The names of omo's own namespaces the caller set, which no child is handed. */
export const reservedNames = (settings: Settings): string[] =>
  [
    ...new Set(
      [...Object.keys(settings.given), ...Object.keys(settings.secrets_given)].filter(isReserved),
    ),
  ].sort();

const handable = (map: Readonly<Record<string, string>>): Record<string, string> =>
  Object.fromEntries(Object.entries(map).filter(([k]) => !describesMachine(k) && !isReserved(k)));

export const handedPlainEnv = (settings: Settings): Record<string, string> => ({
  ...handable(settings.given),
  ...settings.mcp_handed,
});

export const handedSecretEnv = (settings: Settings): Record<string, string> =>
  handable(settings.secrets_given);

export const handedSecretNames = (settings: Settings): ReadonlySet<string> =>
  new Set(Object.keys(handedSecretEnv(settings)));

/** All handed values (env, secrets, and MCP credentials). */
export const handedEnv = (settings: Settings): Record<string, string> => ({
  ...handedPlainEnv(settings),
  ...handedSecretEnv(settings),
});

/** The names `handedEnv` hands over, sorted. */
export const handedNames = (settings: Settings): string[] =>
  Object.keys(handedEnv(settings)).sort();

/** A call that would start or reach a child without the environment its caller handed over. */
export const refuseEnv = (
  reason: string,
  names: readonly string[],
  why: string,
  next_action: string,
): Refusal =>
  new Refusal("unsupported", `${why}, so it would run without ${names.join(", ")}.`, {
    next_action,
    details: { reason, names: [...names] },
  });

export const hostOf = (settings: Settings): Host => ({
  env: settings.env,
  home: settings.home,
  state_dir: settings.stateDir,
  which: (binary) => Bun.which(binary, { PATH: settings.env["PATH"] ?? "" }) ?? undefined,
});

/** Only an ACP request gets the caller's values. Other drivers keep the helper environment. */
export const agentCallHost = (settings: Settings, probe: Pick<Probe, "acp"> | undefined): Host => {
  const host = hostOf(settings);
  if (probe?.acp === undefined) return host;
  return { ...host, agent_env: { ...settings.env, ...handedEnv(settings) } };
};

/**
 * The host the harness's own work for a thread sees: the hooks that act on a thread (fork,
 * interrupt, close, reconfigure) get the environment the thread's child gets, this process's own
 * and what the caller handed over; what they throw reaches the caller masked (handed.ts). Probes
 * of this machine and the SDK's helpers (a surface's usable check, the transports, locating
 * binaries) keep `hostOf`, which never holds a handed value:
 * what a probe answers is kept for every client.
 */
export const handedHost = (settings: Settings): Host => ({
  ...hostOf(settings),
  env: { ...settings.env, ...settings.given, ...settings.secrets_given },
});

type Locatable = Pick<Driver, "id" | "label" | "locate">;

export const locateBinary = (settings: Settings, driver: Locatable): string | undefined =>
  settings.bins[driver.id] ?? driver.locate(hostOf(settings));

// A thread keeps the binary it was created with, so every later send and every runner uses the
// one the creating caller named in `bins`, whatever the caller or the runner's own settings say.
export const harnessBinary = (settings: Settings, driver: Locatable, recorded?: string): string => {
  const found = recorded ?? locateBinary(settings, driver);
  if (found !== undefined) return found;
  throw new Refusal(
    "harness_unavailable",
    `The ${driver.label} binary was not found on this machine.`,
    {
      next_action: `Install ${driver.label} and sign in once interactively, or pass bins["${driver.id}"].`,
    },
  );
};

// A compiled host such as the omo engine reports itself as process.execPath, so a script handed
// to it would start another agent. Bun therefore comes from PATH first.
export const bunBinary = (): string => {
  const onPath = Bun.which("bun");
  if (onPath !== null) return onPath;
  if (basename(process.execPath).startsWith("bun")) return process.execPath;
  throw new Refusal("unsupported", "No bun binary on PATH to run the turn runner with.", {
    next_action: "Put Bun 1.5.0 or newer on PATH.",
  });
};

export { childEnv, type ChildEnvOptions } from "./child-env.ts";

/** The handed names `childEnv` would drop from a child whose driver scrubs `scrub`. */
export const droppedNames = (settings: Settings, scrub: readonly string[]): string[] =>
  Object.entries(handedEnv(settings))
    .filter(([key, value]) => dropped(key, value, scrub))
    .map(([key]) => key)
    .sort();
