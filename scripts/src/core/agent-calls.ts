import type { Infer } from "../../vendor/surface/index.ts";
import type { Surface } from "../driver/contract.ts";
import { surfacesOf } from "../driver/surfaces.ts";
import type { inputs } from "../ops/fields.ts";
import type { Parsed } from "../ops/parse.ts";
import { findDriver, probeSurface } from "./drivers.ts";
import { hostOf, type Settings } from "./env.ts";
import { Refusal } from "./result.ts";

// The calls on a harness that need no thread (plan 5.7): the agent's own sessions, deleting one,
// signing in and out. Each is asked of the harness's first usable surface that offers it (S6),
// on this machine; another machine's caller reaches it through that machine's link.

export type SessionsParams = Parsed<Infer<typeof inputs.sessions>>;
export type SessionDeleteParams = Parsed<Infer<typeof inputs.session_delete>>;
export type LoginParams = Parsed<Infer<typeof inputs.account_login>>;
export type LogoutParams = Parsed<Infer<typeof inputs.account_logout>>;

type Hook = "sessions" | "delete_session" | "login" | "logout";

// `only` names one surface to ask; without it, the first usable one that offers the call.
const surfaceWith = async (settings: Settings, harness: string, hook: Hook, only?: string) => {
  const { driver } = await findDriver(settings, harness);
  const reasons: { readonly id: string; readonly reason: string }[] = [];
  const surfaces = surfacesOf(driver).filter((each) => only === undefined || each.id === only);
  if (surfaces.length === 0)
    throw new Refusal("invalid_arguments", `The ${driver.id} harness has no surface ${only}.`, {
      details: { harness: driver.id, surfaces: surfacesOf(driver).map((each) => each.id) },
    });
  for (const surface of surfaces) {
    if (surface[hook] === undefined) {
      reasons.push({ id: surface.id, reason: `${hook}_unsupported` });
      continue;
    }
    const { binary, usable } = await probeSurface(settings, driver, surface);
    if (usable.ok && binary !== undefined) return { surface, binary };
    reasons.push({ id: surface.id, reason: usable.ok ? "not_located" : usable.reason });
  }
  throw new Refusal("unsupported", `No surface of the ${driver.id} harness offers this call.`, {
    next_action: "Call harnesses() for each surface's state.",
    details: { harness: driver.id, surfaces: reasons },
  });
};

const on = async <T>(
  settings: Settings,
  params: { readonly harness: string; readonly surface?: string },
  hook: Hook,
  run: (surface: Surface, binary: string) => Promise<T>,
) => {
  const { surface, binary } = await surfaceWith(settings, params.harness, hook, params.surface);
  return { harness: params.harness, surface: surface.id, ...(await run(surface, binary)) };
};

export const listAgentSessions = (settings: Settings, params: SessionsParams) =>
  on(settings, params, "sessions", async (surface, binary) => {
    const page = {
      // The workspace by default, as every call's cwd: never every folder the agent knows.
      cwd: params.cwd ?? settings.workspace,
      ...(params.cursor === undefined ? {} : { cursor: params.cursor }),
    };
    return (await surface.sessions?.(hostOf(settings), binary, page)) ?? { sessions: [] };
  });

export const deleteAgentSession = (settings: Settings, params: SessionDeleteParams) =>
  on(settings, params, "delete_session", async (surface, binary) => {
    await surface.delete_session?.(hostOf(settings), binary, params.session_id);
    return { session_id: params.session_id, deleted: true as const };
  });

export const loginAgent = (settings: Settings, params: LoginParams) =>
  on(settings, params, "login", async (surface, binary) => {
    const answer = await surface.login?.(hostOf(settings), binary, params.method_id);
    if (answer === undefined) throw new TypeError("a surface with login answered nothing");
    return answer;
  });

export const logoutAgent = (settings: Settings, params: LogoutParams) =>
  on(settings, params, "logout", async (surface, binary) => {
    await surface.logout?.(hostOf(settings), binary);
    return { signed_out: true as const };
  });
