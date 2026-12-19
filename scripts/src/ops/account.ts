import {
  deleteAgentSession,
  listAgentSessions,
  loginAgent,
  logoutAgent,
} from "../core/calls/agent-calls.ts";
import type { Json } from "../core/disk/files.ts";
import { LOCAL } from "../device/reach.ts";
import { answered, linkTo } from "../link/link.ts";
import { define, type Context } from "./define.ts";
import { inputs } from "./fields.ts";

// The calls on a harness that need no thread (core/calls/agent-calls.ts), on the machine they name.

const machine = async ({ settings, name, runtime }: Context) =>
  runtime.reachOf(await runtime.resolveMachine(settings, name));

const there = async (ctx: Context, op: string, params: object, here: () => Promise<Json>) => {
  const device = await machine(ctx);
  if (device === LOCAL) return here();
  return answered(await linkTo(ctx.settings, device).call(op, { ...params }));
};

const meta = { retry: "write", mutation: null, carries: "both", internal: false } as const;

export function accountOps() {
  const sessions = define(
    {
      ...meta,
      retry: "read",
      name: "sessions",
      description: "List a harness's own sessions on a machine, a page at a time.",
      input: inputs.sessions,
      access: "read",
    },
    (ctx, params) => there(ctx, "sessions", params, () => listAgentSessions(ctx.settings, params)),
  );
  const session_delete = define(
    {
      ...meta,
      name: "session_delete",
      description: "Delete one of a harness's own sessions on a machine.",
      input: inputs.session_delete,
      // It removes what the agent kept, whoever made it, and cannot be undone.
      access: "full",
    },
    (ctx, params) =>
      there(ctx, "session_delete", params, () => deleteAgentSession(ctx.settings, params)),
  );
  const account_login = define(
    {
      ...meta,
      name: "account_login",
      description: "Sign a harness in on a machine, or answer the command a person runs to.",
      input: inputs.account_login,
      access: "operate",
    },
    (ctx, params) => there(ctx, "account_login", params, () => loginAgent(ctx.settings, params)),
  );
  const account_logout = define(
    {
      ...meta,
      name: "account_logout",
      description: "Sign a harness out on a machine.",
      input: inputs.account_logout,
      access: "operate",
    },
    (ctx, params) => there(ctx, "account_logout", params, () => logoutAgent(ctx.settings, params)),
  );
  return { sessions, session_delete, account_login, account_logout };
}
