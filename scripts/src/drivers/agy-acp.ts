import { basename } from "node:path";
import type { Capabilities, Preset } from "../driver/capabilities.ts";
import type { Conversation, Driver, DriverKit, Env, ThreadContext } from "../driver/contract.ts";
import {
  acpOutcome,
  call,
  declinePermission,
  isReplyTo,
  reduceAcp,
  request,
  settledAcp,
  type AcpTurn,
} from "../driver/acp-frames.ts";
import { contextFirst } from "../driver/context-first.ts";
import type { Ask } from "../driver/specs.ts";
import { asText } from "../core/files.ts";
import { assertNever } from "../core/result.ts";
import { models } from "./agy.ts";

// agy's Agent Client Protocol server, `agy acp`: one process per runner, a structured event for
// every message chunk, thought and tool step, and the turn's usage in the prompt's reply. The ACP
// session id is agy's conversation id, so `agy --conversation <session_id>` opens the same
// conversation in agy's own TUI. Each of the two writes the whole conversation when it saves, so
// a turn never starts while such a TUI is open: the one that saved last would drop the other's turns.

const capabilities: Capabilities = {
  steer: false,
  resume: true,
  fork: false,
  structured_output: "prompted",
  usage: "tokens",
  presets: ["full-access", "auto", "accept-edits", "read-only"],
  reasoning: ["low", "medium", "high", "xhigh"],
  handover: "index",
  models: "listed",
  placement: "local",
};

// `full-access` is a launch flag; the others are agy's session modes.
const modeOf = (preset: Preset): string | undefined => {
  switch (preset) {
    case "full-access":
      return undefined;
    case "auto":
      return "auto";
    case "accept-edits":
      return "accept-edits";
    case "read-only":
      return "plan";
    default:
      return assertNever(preset);
  }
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
const singleHolder =
  (open: (thread: ThreadContext) => Conversation) =>
  (thread: ThreadContext): Conversation => {
    const conversation = open(thread);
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
        return outcome;
      },
    };
  };

const openSession = async (ask: Ask, thread: ThreadContext): Promise<string> => {
  const where = { cwd: thread.cwd, mcpServers: [] };
  const sessionId = thread.session?.id;
  if (sessionId === undefined) {
    const made = await call(ask, "session/new", where);
    const id = asText(made["sessionId"]);
    if (id === undefined) throw new Error("session/new answered no sessionId");
    return id;
  }
  await call(ask, "session/resume", { sessionId, ...where });
  return sessionId;
};

const configure = async (ask: Ask, sessionId: string, thread: ThreadContext): Promise<void> => {
  await call(ask, "session/set_model", { sessionId, modelId: thread.model });
  if (thread.reasoning !== undefined) {
    const value = thread.reasoning;
    await call(ask, "session/set_config_option", { sessionId, configId: "thought_level", value });
  }
  const modeId = modeOf(thread.preset);
  if (modeId !== undefined) await call(ask, "session/set_mode", { sessionId, modeId });
};

export const driver = (kit: DriverKit): Driver => {
  const rpc = kit.rpcDriver<AcpTurn>({
    id: "agy-acp",
    contract_version: 1,
    label: "Antigravity CLI over ACP (agy acp)",
    capabilities,
    default_model: "gemini-4-neon-high",
    locate: (host) => host.which("agy"),
    models,
    command: (thread) => ({
      argv: [
        "acp",
        ...(thread.preset === "full-access" ? ["--dangerously-skip-permissions"] : []),
        ...thread.add_dirs.flatMap((dir) => ["--add-dir", dir]),
        ...thread.extra_args,
      ],
      env: {},
    }),
    // agy says nothing until asked; its reply to `initialize` is the ready signal.
    ready: (id) => ({
      probe: request(id, "initialize", { protocolVersion: 1, clientCapabilities: {} }),
      read: (frame) => isReplyTo(frame, id),
    }),
    opened: async (ask, thread) => {
      const id = await openSession(ask, thread);
      await configure(ask, id, thread);
      return { id };
    },
    init: (_turn, id) => ({ id, text: "" }),
    prompt: (turn, id, ref) => ({
      send: request(id, "session/prompt", {
        sessionId: ref?.id,
        prompt: [{ type: "text", text: turn.message }],
      }),
    }),
    abort: (_id, ref) => ({
      jsonrpc: "2.0",
      method: "session/cancel",
      params: { sessionId: ref?.id },
    }),
    answer: declinePermission,
    reduce: reduceAcp,
    session: () => undefined,
    settled: (state, frame) => settledAcp(state) || isReplyTo(frame, state.id),
    finish: async (state) => acpOutcome(state),
  });
  return { ...rpc, open: contextFirst(singleHolder(rpc.open)) };
};
