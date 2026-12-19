import type {
  Account,
  ClientFacts,
  CreateParams,
  DriverKit,
  Host,
  Model,
  Prepared,
  SessionRef,
  Surface,
  ThreadContext,
  Usable,
} from "../../driver-kit/contract.ts";
import { Refusal } from "../../core/primitives/result.ts";
import {
  listModels,
  requireAccess,
  requireLevel,
  requireModel,
  requirePreset,
  T3_DEFAULT,
} from "./catalog.ts";
import { archive, capabilities, fork } from "./client.ts";
import { t3Capabilities } from "./capabilities.ts";
import {
  connect,
  logoutHere,
  stateDirOf,
  Unavailable,
  usableHere,
  type Connected,
  type Seams,
  type Where,
} from "./connect.ts";
import { forgetLaunch, recordLaunch, requireDepth } from "./lineage.ts";
import { Unreachable } from "./mcp.ts";
import { systemSeams } from "./seams.ts";
import { t3Spec } from "./spec.ts";

// The one surface of the t3code harness: T3 Code's MCP endpoint on this machine, a server other
// clients share. Every hook signs in the same way the bridge does and keeps nothing but the grant.

export const SURFACE = "mcp";
export const LABEL = "T3 Code (MCP server)";

const stateDir = (host: Host): string => host.state_dir ?? stateDirOf(host.env, host.home);

const whereOf = (host: Host, binary: string): Where => ({
  t3: binary,
  env: host.env,
  home: host.home,
  stateDir: stateDir(host),
});

const mapUnavailable = (error: unknown): never => {
  if (error instanceof Unavailable) {
    throw new Refusal("harness_unavailable", error.message, {
      next_action: error.next_action,
      details: { harness: "t3code", reason: error.reason },
    });
  }
  if (error instanceof Unreachable) {
    throw new Refusal("harness_unavailable", error.message, {
      next_action: "Check that T3 Code runs on this machine, then call again.",
      details: { harness: "t3code", reason: "no_running_server" },
    });
  }
  throw error;
};

/** A session for a hook that must have one: anything that stops it is the harness being unavailable. */
const reach = async (seams: Seams, host: Host, binary: string): Promise<Connected> => {
  try {
    return await connect(seams, whereOf(host, binary));
  } catch (error) {
    return mapUnavailable(error);
  }
};

const usable =
  (seams: Seams) =>
  async (host: Host, binary: string, client: ClientFacts): Promise<Usable> => {
    if (client.env_given) {
      return {
        ok: false,
        reason: "env_not_shared",
        next_action:
          "T3 Code's server is shared, so a client made with its own env cannot drive it.",
      };
    }
    return usableHere(seams, whereOf(host, binary));
  };

const prepare =
  (seams: Seams) =>
  async (params: CreateParams, host: Host): Promise<Prepared> => {
    requireDepth(stateDir(host), host.env);
    if (params.extra_args.length > 0) {
      throw new Refusal("invalid_arguments", "extra_args cannot reach a running T3 Code server.", {
        next_action: "Drop extra_args.",
      });
    }
    const { session, grant } = await reach(seams, host, params.binary ?? "t3");
    const name = params.model ?? T3_DEFAULT;
    if (name !== T3_DEFAULT) {
      const found = await requireModel(session, name);
      if (params.reasoning !== undefined) requireLevel(found, params.reasoning);
      requirePreset(found, params.preset, grant.access);
      return { cwd_local: true };
    }
    if (params.reasoning !== undefined) {
      throw new Refusal(
        "unsupported",
        "A reasoning level needs a named model: T3 Code's default model is its own choice.",
        {
          next_action:
            'Pass model as <provider instance>/<model id>, as models({ harness: "t3code" }) lists them.',
          details: {
            harness: "t3code",
            kind: "reasoning",
            wanted: params.reasoning,
            reason: "reasoning_needs_model",
          },
        },
      );
    }
    requireAccess(params.preset, grant.access);
    return { cwd_local: true };
  };

const logout =
  (seams: Seams) =>
  async (host: Host, binary: string): Promise<void> => {
    try {
      await logoutHere(seams, whereOf(host, binary));
    } catch (error) {
      mapUnavailable(error);
    }
  };

const account =
  (seams: Seams) =>
  async (host: Host, binary: string): Promise<Account> => {
    try {
      const { grant, session } = await connect(seams, whereOf(host, binary));
      return {
        signed_in: true,
        kind: grant.kind === "oauth" ? "oauth" : "session",
        detail: `MCP client at ${grant.access} on T3 Code ${session.version}`,
      };
    } catch (error) {
      if (!(error instanceof Unavailable || error instanceof Unreachable)) throw error;
      return { signed_in: false, detail: error.message };
    }
  };

const forked =
  (seams: Seams) =>
  async (source: ThreadContext, host: Host): Promise<SessionRef> => {
    if (source.session === undefined)
      throw new Error("the source thread has no T3 Code thread to fork");
    const { session } = await reach(seams, host, source.binary);
    const copy = await fork(session, source.session.id, `fap-drivers fork of ${source.thread}`);
    recordLaunch(stateDir(host), copy, host.env);
    return { id: copy };
  };

const closeThread =
  (seams: Seams) =>
  async (thread: ThreadContext, host: Host): Promise<void> => {
    if (thread.session === undefined) return;
    const { session } = await reach(seams, host, thread.binary);
    await archive(session, thread.session.id);
    forgetLaunch(stateDir(host), thread.session.id);
  };

const models =
  (seams: Seams) =>
  async (host: Host, binary: string): Promise<readonly Model[]> => {
    const { session } = await reach(seams, host, binary);
    return listModels((await capabilities(session)).providers);
  };

/** The surface, with what it reaches injected; the driver file hands it the real ones. */
export const t3Surface = (kit: DriverKit, seams: Seams = systemSeams): Surface => {
  const locate = (host: Host): string | undefined => host.which("t3");
  return {
    id: SURFACE,
    label: LABEL,
    capabilities: t3Capabilities,
    shared_server: true,
    locate,
    usable: usable(seams),
    models: models(seams),
    account: account(seams),
    logout: logout(seams),
    fork: forked(seams),
    prepare: prepare(seams),
    close_thread: closeThread(seams),
    open: (thread) =>
      kit.rpcDriver(t3Spec(thread, { id: "t3code", label: LABEL, locate })).open(thread),
  };
};
