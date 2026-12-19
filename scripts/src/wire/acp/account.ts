import type { OneshotOptions } from "./oneshot.ts";
import { asText, isRecord, type Json } from "../../core/disk/files.ts";
import { Refusal } from "../../core/primitives/result.ts";
import type { AgentSessions, LoginAnswer } from "../../driver-kit/contract.ts";
import type { AcpVersion } from "./capabilities.ts";
import { fapObject } from "./names.ts";
import { grantedBy } from "./session.ts";
import type { Initialized } from "./negotiate.ts";

// The calls on an ACP agent that need no thread (plan 5.7): its own session list and deletion, and
// signing in and out. Each is sent only when the agent advertises it. A sign-in method of type
// `terminal` is a command for a person to run on that machine: its argv and environment are
// answered and nothing runs, with each name that changes program lookup or loading flagged.

/** An agent asked once for its `initialize` answer, and able to answer one request more. */
/** How long an agent may take over a sign-in it runs itself. */
export const SIGN_IN_MS = 10 * 60_000;

export type Short = {
  readonly initialized: Initialized;
  readonly call: (method: string, params: Json, options?: OneshotOptions) => Promise<Json>;
};

const unsupported = (what: string, capability: string) =>
  new Refusal("unsupported", `The agent does not advertise ${what}.`, {
    details: { reason: "agent_capability", capability },
  });

export const requireCapability = (
  agent: Short,
  version: AcpVersion,
  capability: string,
  what: string,
): void => {
  if (grantedBy(version, agent.initialized.agent_capabilities)[capability] !== true)
    throw unsupported(what, capability);
};

export const listSessions = async (
  agent: Short,
  version: AcpVersion,
  page: { readonly cwd?: string; readonly cursor?: string },
): Promise<AgentSessions> => {
  // v2 lists every agent's sessions; v1 only an agent that advertises a list.
  if (version === "v1") requireCapability(agent, version, "sessions.list", "session/list");
  const answer = await agent.call("session/list", {
    ...(page.cwd === undefined ? {} : { cwd: page.cwd }),
    ...(page.cursor === undefined ? {} : { cursor: page.cursor }),
  });
  const sessions = Array.isArray(answer["sessions"]) ? answer["sessions"].filter(isRecord) : [];
  const next = asText(answer["nextCursor"]);
  return {
    sessions: sessions.map((session) => fapObject(session)),
    ...(next === undefined ? {} : { next_cursor: next }),
  };
};

export const deleteSession = async (agent: Short, version: AcpVersion, session_id: string) => {
  requireCapability(agent, version, "sessions.delete", "session/delete");
  await agent.call("session/delete", { sessionId: session_id });
};

// Names that decide which program runs or what it loads: a person reading the command is told.
// Besides the search paths and preloads, a shell's startup file (BASH_ENV, ENV), an interpreter's
// load options (PERL5OPT, RUBYOPT, JAVA_TOOL_OPTIONS, PYTHONSTARTUP), the command git runs for ssh,
// and HOME, which decides every per-user file a program reads.
const LOADING =
  /^(PATH|HOME|LD_.*|DYLD_.*|NODE_OPTIONS|NODE_PATH|PYTHONPATH|PYTHONHOME|PYTHONSTARTUP|BUN_.*|.*_PRELOAD|BASH_ENV|ENV|PERL5OPT|PERL5LIB|RUBYOPT|RUBYLIB|JAVA_TOOL_OPTIONS|_JAVA_OPTIONS|GIT_SSH_COMMAND|GIT_SSH)$/;

const strings = (value: readonly unknown[]): value is readonly string[] =>
  value.every((each) => typeof each === "string");

// The command is answered exactly or not at all: an argument or a value that is not a string
// would have to be dropped or reworded, and the person would run something else.
const malformed = (method: Json): Refusal =>
  new Refusal("unsupported", "The agent's terminal sign-in method is not a command of strings.", {
    next_action: "Sign in by the agent's own instructions, or use another sign-in method.",
    details: { reason: "terminal_method_malformed", method_id: asText(method["id"]) ?? "" },
  });

const terminal = (method: Json, binary: string): LoginAnswer => {
  const given = method["args"] ?? [];
  const named = method["env"] ?? {};
  if (!Array.isArray(given) || !strings(given)) throw malformed(method);
  if (!isRecord(named) || !strings(Object.values(named))) throw malformed(method);
  const args = [...given];
  const env = Object.fromEntries(
    Object.entries(named).map(([name, value]) => [name, String(value)]),
  );
  const flagged = Object.keys(env).filter((name) => LOADING.test(name));
  return {
    method_type: "terminal",
    method_id: asText(method["id"]) ?? "",
    argv: [binary, ...args],
    env,
    ...(flagged.length === 0 ? {} : { flagged }),
  };
};

export const login = async (
  agent: Short,
  version: AcpVersion,
  binary: string,
  method_id: string | undefined,
): Promise<LoginAnswer> => {
  const methods = agent.initialized.auth_methods;
  const method =
    method_id === undefined ? methods[0] : methods.find((each) => each["id"] === method_id);
  if (method === undefined) {
    throw new Refusal(
      "invalid_arguments",
      method_id === undefined
        ? "The agent lists no sign-in method."
        : `The agent has no sign-in method "${method_id}".`,
      {
        details: { methods: methods.map((each) => asText(each["id"]) ?? "") },
      },
    );
  }
  if (method["type"] === "terminal") return terminal(method, binary);
  const id = asText(method["id"]) ?? "";
  // A sign-in the agent runs may wait for a person in a browser: it has a bound of its own.
  await agent.call(
    version === "v2" ? "auth/login" : "authenticate",
    { methodId: id },
    { timeout_ms: SIGN_IN_MS },
  );
  return { method_type: "agent", method_id: id, signed_in: true };
};

export const logout = async (agent: Short, version: AcpVersion): Promise<void> => {
  // v2 offers logout whenever the agent lists a sign-in method; v1 only when it advertises it.
  if (version === "v2") {
    if (agent.initialized.auth_methods.length === 0) throw unsupported("auth/logout", "account");
    await agent.call("auth/logout", {});
    return;
  }
  requireCapability(agent, version, "account.logout", "logout");
  await agent.call("logout", {});
};
