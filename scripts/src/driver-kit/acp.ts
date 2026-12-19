import type { Json } from "../core/disk/files.ts";
import { PRESETS, type Capabilities, type Preset } from "./capabilities.ts";
import {
  CONTRACT_VERSION,
  type Driver,
  type DriverKit,
  type Env,
  type Host,
  type Probe,
  type Surface,
  type ThreadContext,
} from "./contract.ts";
import { checkPublication } from "../core/redaction/publication.ts";
import { mergeEnv } from "./frames.ts";
import { contextFirst } from "./context-first.ts";
import { launchOf, which } from "./fap.ts";
import { agentAt, ACP_VERSIONS, type FapSpec, envSecrets } from "./fap-spec.ts";
import type { AcpVersion } from "../wire/acp/capabilities.ts";
import { factsOf, versionProblem } from "../wire/acp/negotiate.ts";
import { grantedBy } from "../wire/acp/session.ts";
import { authStatus } from "../wire/acp/auth.ts";
import { deleteSession, listSessions, login, logout, type Short } from "../wire/acp/account.ts";
import { forkSession, optionModels } from "../wire/acp/fork.ts";
import { probeAgent } from "../wire/acp/probe.ts";
import { oneshot, type OneshotOptions } from "../wire/acp/oneshot.ts";
import { Refusal } from "../core/primitives/result.ts";
import { acpWire, type AcpTurn } from "../wire/acp/spec.ts";

// An ACP agent attached by a spec file with `"wire": "acp"`: the driver kit runs the generic wire
// (wire/acp/), as fap.ts runs the FAP wire. Each ACP version is a surface (`acp-v1`); what the
// surface offers is the most the spec allows until its probe asks the agent, and a thread keeps
// what the probe granted when it was created.

const presetsOf = (spec: FapSpec): readonly Preset[] => {
  const mapped = spec.acp?.presets;
  if (mapped === undefined) return ["full-access"];
  return PRESETS.filter((preset) => mapped[preset] !== undefined);
};

// The block types each version can carry. v2's content union is open: a block of a type no surface
// names goes to the agent as written (R03); v1's is closed.
/** The block types each version's surface carries beside the baseline; `other` is an extension block. */
export const CARRIED: Readonly<Record<AcpVersion, readonly string[]>> = {
  v1: ["image", "audio", "resource"],
  v2: ["image", "audio", "resource", "skill", "other"],
};

// The most a surface can offer before its agent is asked.
const ceilingOf = (spec: FapSpec, version: AcpVersion): Capabilities => ({
  steer: true,
  resume: true,
  fork: true,
  structured_output: "prompted",
  usage: spec.usage ?? "tokens",
  presets: presetsOf(spec),
  reasoning: spec.acp?.reasoning ?? [],
  handover: "native",
  models: "free",
  placement: "local",
  content: CARRIED[version],
  // The most it offers: the sign-in read, which its agent's auth.status then grants or not.
  account: true,
  mcp: ["stdio", "http", "sse"],
  system_prompt: ["append", "override"],
});

const CONTENT: Readonly<Record<string, string>> = {
  "content.image": "image",
  "content.audio": "audio",
  "content.resource": "resource",
  "content.skill": "skill",
};

/**
 * The ceiling narrowed by what the agent's `initialize` granted; v2 steers by a second prompt, and
 * an unnamed block type needs no grant.
 */
export const grantedCapabilities = (
  ceiling: Capabilities,
  granted: Readonly<Record<string, boolean>>,
  steering: boolean,
  version: AcpVersion,
): Capabilities => ({
  ...ceiling,
  steer: steering,
  // Sign-in state readable without a turn: only from an agent that advertises auth/status.
  account: granted["account.status"] === true,
  // Every v1 agent takes stdio servers; v2 says so, as it says http and sse on both.
  mcp: [
    ...(version === "v1" || granted["mcp.stdio"] === true ? (["stdio"] as const) : []),
    ...(granted["mcp.http"] === true ? (["http"] as const) : []),
    ...(granted["mcp.sse"] === true ? (["sse"] as const) : []),
  ],
  system_prompt:
    granted["system_prompt"] === true
      ? granted["system_prompt.override"] === true
        ? ["append", "override"]
        : ["append"]
      : [],
  ...(granted["add_dirs"] === true ? {} : { add_dirs: false as const }),
  resume: granted["resume"] === true,
  fork: granted["fork"] === true,
  models: granted["models"] === true ? "listed" : "free",
  content: [
    ...Object.entries(CONTENT).flatMap(([name, type]) => (granted[name] === true ? [type] : [])),
    ...(version === "v2" ? ["other"] : []),
  ],
});

export const acpDriver = (spec: FapSpec, kit: DriverKit): Driver => {
  // The driver's own capabilities are the most any of its surfaces offers: v2's, which hold v1's.
  // The driver offers the most of the versions its spec lists (the content gate a create reads
  // before a surface is chosen); v2 carries every type v1 does, and a v1-only agent carries none
  // of v2's.
  const ceiling = ceilingOf(spec, (spec.acp?.versions ?? ACP_VERSIONS).includes(2) ? "v2" : "v1");
  const at = agentAt(spec.command);
  const interpreter = at === 0 ? undefined : spec.command[0];
  const locate = (host: Host): string | undefined => {
    const agent = which(host, spec.command[at] ?? "");
    if (agent === undefined) return undefined;
    return interpreter !== undefined && which(host, interpreter) === undefined ? undefined : agent;
  };
  const presetArgs = (thread: ThreadContext): readonly string[] =>
    spec.acp?.presets?.[thread.preset]?.args ?? [];
  const launch = (thread: ThreadContext) => {
    const { argv, program } = launchOf(spec.command, thread);
    return {
      ...(program === undefined ? {} : { program }),
      argv: [...argv, ...presetArgs(thread), ...thread.extra_args],
      env: { ...spec.env },
    };
  };
  const identity = {
    id: spec.id,
    contract_version: CONTRACT_VERSION,
    label: spec.label,
    capabilities: ceiling,
    default_model: spec.default_model ?? "default",
    hidden_env: envSecrets(spec),
    locate,
  } as const;
  // A short-lived agent's command: the spec's launch with the given environment and the spec's own.
  const shortLived = (binary: string, given: Env) => {
    const { argv, program } = launchOf(spec.command, { binary, env: given });
    const env = mergeEnv(given, spec.env ?? {});
    return { argv: [program ?? binary, ...argv], env };
  };
  const surfaceOf = (number: number): Surface => {
    const version: AcpVersion = number === 2 ? "v2" : "v1";
    const surfaceCeiling = ceilingOf(spec, version);
    const driver = kit.rpcDriver<AcpTurn>({
      ...identity,
      ...acpWire(version, spec.acp ?? {}, launch),
    });
    // The cached initialize answer is shared by every client. Only the request process
    // below may see the calling client's environment.
    const initialize = (host: Host, binary: string, refresh: boolean) =>
      probeAgent(
        host,
        binary,
        { ...shortLived(binary, host.env), spec: JSON.stringify(spec) },
        version,
        refresh,
      );
    const short = async <T>(host: Host, binary: string, work: (agent: Short) => Promise<T>) => {
      const initialized = await initialize(host, binary, false);
      const call = async (method: string, params: Json, options?: OneshotOptions) => {
        const command = shortLived(binary, host.agent_env ?? host.env);
        checkPublication(command.argv);
        const [, answer = {}] = await oneshot(
          command,
          version,
          host.home,
          [{ method, params }],
          options,
        );
        return answer;
      };
      const result = await work({ initialized, call });
      checkPublication(result);
      return result;
    };
    const calls = {
      sessions: (
        host: Host,
        binary: string,
        page: { readonly cwd?: string; readonly cursor?: string },
      ) => short(host, binary, (agent) => listSessions(agent, version, page)),
      delete_session: (host: Host, binary: string, session_id: string) =>
        short(host, binary, (agent) => deleteSession(agent, version, session_id)),
      login: (host: Host, binary: string, method_id?: string) =>
        short(host, binary, (agent) => login(agent, version, binary, method_id)),
      logout: (host: Host, binary: string) =>
        short(host, binary, (agent) => logout(agent, version)),
      account: (host: Host, binary: string) =>
        short(host, binary, (agent) => authStatus(agent, version)),
      fork: (source: ThreadContext) =>
        forkSession(shortLived(source.binary, source.env), version, source),
      // Only an agent that advertises session/options is asked for it. The core already chooses
      // only a surface whose probe granted a list; this second guard keeps the surface honest when
      // it is called on its own.
      models: (host: Host, binary: string) =>
        short(host, binary, async (agent) => {
          if (grantedBy(version, agent.initialized.agent_capabilities)["models"] !== true)
            throw new Refusal("unsupported", "The agent lists no models; it takes any name.", {
              details: { reason: "models_unlisted" },
            });
          return optionModels(await agent.call("session/options", { cwd: host.home }));
        }),
    };
    const probe = async (host: Host, binary: string, refresh: boolean): Promise<Probe> => {
      const answered = await initialize(host, binary, refresh);
      // An agent asked for v2 that answers v1 is kept as v1: the v1 surface asks it as v1. Any
      // other answer is kept, and a runner refuses the turn it cannot serve.
      if (version === "v2" && answered.protocol_version !== 2)
        throw new Error(versionProblem(version, answered) ?? "the agent does not speak ACP v2");
      const granted = grantedBy(version, answered.agent_capabilities);
      return {
        capabilities: grantedCapabilities(
          surfaceCeiling,
          granted,
          version === "v2" || answered.steering,
          version,
        ),
        acp: factsOf(version, answered),
      };
    };
    return {
      id: `acp-${version}`,
      label: `${spec.label} (ACP ${version})`,
      capabilities: surfaceCeiling,
      locate,
      probe,
      ...calls,
      open: contextFirst(driver.open),
    };
  };
  // D1: the spec's order, v1 first by default while ACP calls v2 a Preview.
  const surfaces = (spec.acp?.versions ?? ACP_VERSIONS).map(surfaceOf);
  const [first] = surfaces;
  if (first === undefined) throw new TypeError(`${spec.id} lists no ACP version`);
  return { ...identity, open: first.open, surfaces };
};
