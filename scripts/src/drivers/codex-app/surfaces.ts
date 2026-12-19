import { defaults, type CodexDefaults } from "./local.ts";
import type { Level } from "../../driver-kit/capabilities.ts";
import { LEVELS } from "../../driver-kit/capabilities.ts";
import type {
  Account,
  CreateParams,
  Prepared,
  DriverKit,
  Host,
  Model,
  SessionRef,
  ThreadContext,
  Surface,
  Usable,
} from "../../driver-kit/contract.ts";
import { systemClock, type Clock } from "../../driver-kit/rpc-answers.ts";
import type { Ask, Frame } from "../../driver-kit/specs.ts";
import { asText, isRecord } from "../../core/disk/files.ts";
import { existsSync } from "node:fs";
import { controlSocket, NoServer, ownTarget, withServer, type Target } from "./client.ts";
import { ownUsable } from "./probe.ts";
import { appCapabilities, appSpec, type Wire } from "./spec.ts";
import { naming } from "./title.ts";
import { forkThread, ownArgsProblem, request } from "./wire.ts";
import { titling } from "../../driver-kit/titling.ts";
import { Refusal } from "../../core/primitives/result.ts";

// `app-server` joins a server already running on this machine (the desktop app's or a daemon's);
// `app-server-own` starts one on stdio for the runner. A server is shared by every client of it,
// so a caller who handed in its own environment never attaches to one.

const ACCOUNT_KINDS: Readonly<Record<string, string>> = {
  apiKey: "api_key",
  chatgpt: "chatgpt",
  amazonBedrock: "amazon_bedrock",
  gcp: "gcp",
};

export const accountOf = (result: Frame): Account => {
  const account = result["account"];
  if (isRecord(account)) {
    const type = asText(account["type"]) ?? "unknown";
    const plan = asText(account["planType"]);
    return {
      signed_in: true,
      kind: ACCOUNT_KINDS[type] ?? type,
      ...(plan === undefined ? {} : { detail: `plan ${plan}` }),
    };
  }
  return result["requiresOpenaiAuth"] === true
    ? { signed_in: false, detail: "codex is not signed in; run `codex login` once on this machine" }
    : { signed_in: true, kind: "provider", detail: "the configured model provider signs requests" };
};

const levelOf = (effort: string): Level | undefined =>
  effort === "none" ? "off" : LEVELS.find((level) => level === effort);

const modelOf = (entry: Frame): Model | undefined => {
  const id = asText(entry["id"]) ?? asText(entry["model"]);
  if (id === undefined) return undefined;
  const efforts = Array.isArray(entry["supportedReasoningEfforts"])
    ? entry["supportedReasoningEfforts"].filter(isRecord)
    : [];
  const reasoning = efforts.flatMap(
    (option) => levelOf(asText(option["reasoningEffort"]) ?? "") ?? [],
  );
  const label = asText(entry["displayName"]);
  return {
    id,
    ...(label === undefined ? {} : { label }),
    ...(reasoning.length === 0 ? {} : { reasoning }),
  };
};

// Every page, to the end; a server that hands back a cursor it already gave is not believed.
const listModels = async (ask: Ask): Promise<Model[]> => {
  const models: Model[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  do {
    const result = await request(ask, "model/list", cursor === undefined ? {} : { cursor });
    const data = Array.isArray(result["data"]) ? result["data"].filter(isRecord) : [];
    models.push(...data.flatMap((entry) => modelOf(entry) ?? []));
    cursor = asText(result["nextCursor"]);
    if (cursor !== undefined && seen.has(cursor)) {
      throw new Error(`codex repeated the model list cursor ${cursor}`);
    }
    if (cursor !== undefined) seen.add(cursor);
  } while (cursor !== undefined);
  return models;
};

const refuseArgs = (problem: string): never => {
  throw new Refusal("invalid_arguments", `extra_args cannot be used here: ${problem}.`, {
    next_action: "Drop extra_args, or pass surface exec, whose command line takes them.",
  });
};

const ownPrepare = async (params: CreateParams): Promise<Prepared> => {
  const problem = ownArgsProblem(params.extra_args);
  return problem === undefined ? { cwd_local: true } : refuseArgs(problem);
};

// A running server was started by someone else, so no command line of this thread reaches it.
const attachPrepare = async (params: CreateParams): Promise<Prepared> =>
  params.extra_args.length === 0
    ? { cwd_local: true }
    : refuseArgs("a running app server takes no command line from a thread");

const forked = async (
  ask: Ask,
  source: ThreadContext,
  ref: SessionRef,
  provider?: string,
): Promise<SessionRef> => {
  const result = await request(ask, "thread/fork", forkThread(source, ref, provider));
  const id = isRecord(result["thread"]) ? asText(result["thread"]["id"]) : undefined;
  if (id === undefined) throw new Error("codex answered thread/fork without a thread");
  return { id };
};

const sourceRef = (source: ThreadContext): SessionRef => {
  if (source.session === undefined)
    throw new Error("the source thread has no codex session to fork");
  return source.session;
};

const attachUsable =
  (clock: Clock) =>
  async (host: Host, _binary: string, client: { readonly env_given: boolean }): Promise<Usable> => {
    if (client.env_given) {
      return {
        ok: false,
        reason: "env_not_shared",
        next_action:
          "A running codex server is shared, so a client made with its own env starts one of its own.",
      };
    }
    const socket = controlSocket(host.env, host.home);
    const none: Usable = {
      ok: false,
      reason: "no_running_server",
      next_action: `No codex app server listens on ${socket}.`,
    };
    if (!existsSync(socket)) return none;
    try {
      await withServer({ kind: "socket", socket }, clock, () => Promise.resolve());
      return { ok: true };
    } catch (error) {
      if (error instanceof NoServer) return none;
      if (!(error instanceof Error)) throw error;
      return { ok: false, reason: "handshake_failed", next_action: error.message };
    }
  };

/** The two app-server surfaces, richest first; `clock` bounds the handshake of a check. */
export const appServerSurfaces = (
  kit: DriverKit,
  clock: Clock = systemClock,
  local: CodexDefaults = defaults,
): readonly Surface[] => {
  const locate = (host: Host): string | undefined => host.which("codex");
  const surface = (id: string, label: string, wire: (thread: ThreadContext) => Wire) => ({
    id,
    label,
    capabilities: appCapabilities,
    locate,
    open: titling("Codex", (thread) => {
      const named = naming(thread.title);
      const spec = appSpec(wire(thread), thread, { id: "codex", label, locate }, named, local);
      return { conversation: kit.rpcDriver(spec).open(thread), title: named.title };
    }),
  });
  const socketOf = (host: Host): Target => ({
    kind: "socket",
    socket: controlSocket(host.env, host.home),
  });
  const threadSocket = (thread: ThreadContext): string =>
    controlSocket(thread.env, thread.env["HOME"] ?? "");
  return [
    {
      ...surface("app-server", "Codex app server (running)", (thread) => ({
        kind: "attach",
        socket: threadSocket(thread),
      })),
      shared_server: true,
      prepare: attachPrepare,
      usable: attachUsable(clock),
      models: (host) => withServer(socketOf(host), clock, listModels),
      account: (host) =>
        withServer(socketOf(host), clock, async (ask) =>
          accountOf(await request(ask, "account/read", {})),
        ),
      fork: (source) =>
        withServer({ kind: "socket", socket: threadSocket(source) }, clock, (ask) =>
          forked(ask, source, sourceRef(source), local.provider),
        ),
    },
    {
      ...surface("app-server-own", "Codex app server (own)", () => ({ kind: "own" })),
      usable: ownUsable(clock),
      prepare: ownPrepare,
      models: (host, binary) =>
        withServer(ownTarget(binary, host.env, host.home, local.provider), clock, listModels),
      account: (host, binary) =>
        withServer(ownTarget(binary, host.env, host.home, local.provider), clock, async (ask) =>
          accountOf(await request(ask, "account/read", {})),
        ),
      fork: (source) =>
        withServer(ownTarget(source.binary, source.env, source.cwd, local.provider), clock, (ask) =>
          forked(ask, source, sourceRef(source), local.provider),
        ),
    },
  ];
};
