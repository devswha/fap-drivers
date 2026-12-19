import { basename, join } from "node:path";
import { acpDriver } from "../driver-kit/acp.ts";
import type { Capabilities } from "../driver-kit/capabilities.ts";
import type {
  Conversation,
  Driver,
  DriverKit,
  Env,
  Surface,
  ThreadContext,
  TurnOutcome,
} from "../driver-kit/contract.ts";
import type { FapSpec } from "../driver-kit/fap-spec.ts";
import { isRegionBlocked, models, REGION_BLOCKED_HINT } from "./agy.ts";

// agy's Agent Client Protocol server, `agy acp`, on the generic ACP wire (wire/acp/): its spec
// below is all that differs from any other ACP agent. The ACP session id is agy's conversation
// id, so `agy --conversation <session_id>` opens the same conversation in agy's own TUI. Each of
// the two writes the whole conversation when it saves, so a turn never starts while such a TUI is
// open: the one that saved last would drop the other's turns.

// `full-access` is a launch flag; the others are agy's session modes. agy lists its models
// itself (agy.ts) and is handed the index handover, as it was before it ran on the generic wire.
// Telemetry is off, and so is the auto-update: a runner holds one `agy acp` for a whole queue of
// turns, and an update would change the binary under it and the identity its probe is kept under
// (code-yeongyu/fap-drivers#11; the launch data follows ovis's shared/agents/agy.json, MIT, THIRD_PARTY_NOTICES.md).
export const AGY_SPEC: FapSpec = {
  fap: 1,
  id: "agy-acp",
  label: "Antigravity CLI over ACP (agy acp)",
  wire: "acp",
  command: ["agy", "acp", "--disable-telemetry"],
  env: { AGY_CLI_DISABLE_AUTO_UPDATE: "1" },
  default_model: "gemini-4-neon-high",
  usage: "tokens",
  acp: {
    versions: [1],
    presets: {
      "full-access": { args: ["--dangerously-skip-permissions"] },
      auto: { mode: "auto" },
      "accept-edits": { mode: "accept-edits" },
      "read-only": { mode: "plan" },
    },
    reasoning: ["low", "medium", "high", "xhigh"],
  },
};

// agy 1.5.18 advertises neither `_session/steering` nor a session fork: it never steers or forks,
// whatever the wire's ceiling says.
const agyFacts = (capabilities: Capabilities): Capabilities => ({
  ...capabilities,
  steer: false,
  fork: false,
  handover: "index",
  models: "listed",
});

// agy reports a failure of its model backend (a refused request, an exhausted quota) not as an
// error but as one message chunk of its own, `\n⚠ <message>\n`, then ends the prompt `end_turn`.
// Such a notice closing the turn is the backend's failure, and the turn ends `error` with the
// message; one the agent goes on past is part of its answer.
const NOTICE = /\n\u26a0 ([^\n]+)\n$/u;

export const backendFailure = (outcome: TurnOutcome): TurnOutcome => {
  if (outcome.status !== "success" || outcome.harness_status !== "end_turn") return outcome;
  const found = NOTICE.exec(outcome.response);
  if (found === null || found[1] === undefined) return outcome;
  const error = found[1];
  return {
    ...outcome,
    status: "error",
    response: outcome.response.slice(0, found.index),
    error,
    ...(isRegionBlocked(error)
      ? { error_kind: "region_blocked", next_action: REGION_BLOCKED_HINT }
      : {}),
  };
};

const RESUME_FLAGS = new Set(["--conversation", "--resume", "-r"]);

/** The pids of `agy` TUI processes in `ps -A -o pid=,args=` output that hold `session` open. */
export const tuiHolding = (ps: string, session: string): number[] =>
  ps.split("\n").flatMap((line) => {
    const [pid, ...args] = line.trim().split(/\s+/);
    const at = args.findIndex((arg) => basename(arg) === "agy");
    if (pid === undefined || at === -1 || args[at + 1] === "acp") return [];
    const rest = args.slice(at + 1);
    const held = rest.some(
      (arg, index) =>
        (RESUME_FLAGS.has(arg) && rest[index + 1] === session) ||
        [...RESUME_FLAGS].some((flag) => arg === `${flag}=${session}`),
    );
    return held ? [Number(pid)] : [];
  });

// ps gets only what finds it: the agent's environment, handed values included, is not its.
const listProcesses = async (env: Env): Promise<string> => {
  const ps = Bun.spawn(["ps", "-A", "-o", "pid=,args="], {
    env: { PATH: env["PATH"] ?? "/bin:/usr/bin" },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
  });
  const [listed, code] = await Promise.all([new Response(ps.stdout).text(), ps.exited]);
  if (code !== 0) throw new Error(`ps exited with code ${code}`);
  return listed;
};

/**
 * Why a turn on `session` must not start: an agy TUI holds it open, or the process list could
 * not be read, in which case a TUI could hold it unseen. Undefined when nothing holds it.
 */
const heldBy = async (session: string, env: Env): Promise<string | undefined> => {
  let listed: string;
  try {
    listed = await listProcesses(env);
  } catch (error) {
    return `cannot check for an agy TUI holding conversation ${session}: ${error instanceof Error ? error.message : String(error)}`;
  }
  const pids = tuiHolding(listed, session);
  if (pids.length === 0) return undefined;
  return `agy's TUI holds conversation ${session} open (pid ${pids.join(", ")}); quit it before the next turn, or one of the two would drop the other's turns`;
};

// Checked before every turn, not only when a child starts: a runner serving queued turns keeps
// one child, and a TUI opened between two of them must stop the second. The child is stopped
// too, so its copy of the conversation, older than what the TUI may save, is never written back.
// A TUI opened while a turn ran cannot be refused any more, so that turn says so in a notice.
/** Where agy writes its ACP log for a thread: the thread's own folder, so a failed turn keeps it. */
export const AGY_LOG = "agy-acp.log";

const logged = (thread: ThreadContext): ThreadContext =>
  thread.thread_dir === undefined
    ? thread
    : {
        ...thread,
        extra_args: ["--log-file", join(thread.thread_dir, AGY_LOG), ...thread.extra_args],
      };

const singleHolder =
  (open: (thread: ThreadContext) => Conversation) =>
  (thread: ThreadContext): Conversation => {
    const conversation = open(logged(thread));
    let session = thread.session?.id;
    return {
      ...conversation,
      run: async (turn, io) => {
        const held = session === undefined ? undefined : await heldBy(session, thread.env);
        if (held !== undefined) {
          await conversation.close();
          return { status: "error", response: "", error: held };
        }
        // The kit stores the session the moment the child names it, before any outcome exists.
        const outcome = await conversation.run(turn, {
          ...io,
          session: (ref) => {
            session = ref.id;
            io.session(ref);
          },
        });
        const late = session === undefined ? undefined : await heldBy(session, thread.env);
        if (late !== undefined) {
          io.emit({ type: "notice", text: `${late}; this turn may be missing from it` });
          await conversation.close();
        }
        return backendFailure(outcome);
      },
    };
  };

// Each surface of the generic driver, with agy's own facts, its model list and the TUI check.
const agySurface = (surface: Surface): Surface => {
  // agy forks no session, so its surfaces carry no fork.
  const { probe, fork: _fork, ...rest } = surface;
  return {
    ...rest,
    capabilities: agyFacts(surface.capabilities),
    models,
    ...(probe === undefined
      ? {}
      : {
          probe: async (...args: Parameters<typeof probe>) => {
            const probed = await probe(...args);
            return { ...probed, capabilities: agyFacts(probed.capabilities) };
          },
        }),
    open: singleHolder(surface.open),
  };
};

export const driver = (kit: DriverKit): Driver => {
  const generic = acpDriver(AGY_SPEC, kit);
  const surfaces = (generic.surfaces ?? []).map(agySurface);
  const [first] = surfaces;
  if (first === undefined) throw new TypeError("agy-acp has no surface");
  return {
    ...generic,
    capabilities: agyFacts(generic.capabilities),
    models,
    open: first.open,
    surfaces,
  };
};
