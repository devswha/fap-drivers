import { asNumber, asText, isRecord, type Json } from "../../core/disk/files.ts";
import { declareClient, readAgent, type AcpVersion } from "./capabilities.ts";

// `initialize`: the host says the version it pins and what it serves as a client, and the agent
// answers its version, its capabilities and how one signs in. A thread keeps its version, so an
// answer naming another one ends the turn (`acp_version_changed`) rather than talk past it.

export const CLIENT_INFO = { name: "fap-drivers", title: "fap-drivers", version: "1" } as const;

export const VERSION_NUMBER: Readonly<Record<AcpVersion, number>> = { v1: 1, v2: 2 };

/** The `initialize` params the host sends on `version`; `served` is what its peer serves, `asked` the creating client's capabilities. */
export const initializeParams = (version: AcpVersion, served: Json = {}, asked?: Json): Json =>
  version === "v1"
    ? {
        protocolVersion: VERSION_NUMBER[version],
        clientCapabilities: declareClient(version, served, asked),
        clientInfo: CLIENT_INFO,
      }
    : {
        protocolVersion: VERSION_NUMBER[version],
        info: CLIENT_INFO,
        capabilities: declareClient(version, served, asked),
      };

/** What an agent's `initialize` answer says, as the host keeps it. */
export type Initialized = {
  readonly protocol_version: number | undefined;
  /** The agent's own `agentCapabilities`, kept whole with its `_meta`. */
  readonly agent_capabilities: Json;
  readonly agent_info?: Json;
  readonly auth_methods: readonly Json[];
  /** The agent advertises the `_session/steering` extension in its `_meta`. */
  readonly steering: boolean;
  /** The whole answer, so the face can give back every capability and `_meta` at its path. */
  readonly raw: Json;
};

const steeringOf = (answer: Json, capabilities: Json): boolean =>
  [answer["_meta"], capabilities["_meta"]].some((meta) => {
    const steering = isRecord(meta) ? meta["steering"] : undefined;
    return isRecord(steering) && steering["supported"] === true;
  });

// v1 names the agent's side `agentCapabilities` and `agentInfo`, v2 `capabilities` and `info`.
export const readInitialize = (answer: Json): Initialized => {
  const own = answer["agentCapabilities"] ?? answer["capabilities"];
  const capabilities = isRecord(own) ? own : {};
  const info = answer["agentInfo"] ?? answer["info"];
  const methods = answer["authMethods"];
  return {
    protocol_version: asNumber(answer["protocolVersion"]),
    agent_capabilities: capabilities,
    ...(isRecord(info) ? { agent_info: info } : {}),
    auth_methods: Array.isArray(methods) ? methods.filter(isRecord) : [],
    steering: steeringOf(answer, capabilities),
    raw: answer,
  };
};

/** Why a runner's `initialize` answer cannot serve a thread pinned to `version`, if it cannot. */
export const versionProblem = (version: AcpVersion, answered: Initialized): string | undefined => {
  if (answered.protocol_version === VERSION_NUMBER[version]) return undefined;
  const said =
    answered.protocol_version === undefined
      ? "no version"
      : `version ${String(answered.protocol_version)}`;
  return `the agent answered ${said} to initialize; this thread speaks ACP ${version}`;
};

/** The facts harnesses() shows for an ACP surface. */
export const factsOf = (version: AcpVersion, answered: Initialized): Json => ({
  version: answered.protocol_version ?? null,
  /** Each FAP capability name of the map (capabilities.ts), and whether the agent grants it. */
  granted: readAgent(version, answered.agent_capabilities),
  surface_version: version,
  ...(answered.agent_info === undefined
    ? {}
    : {
        agent: {
          name: asText(answered.agent_info["name"]) ?? null,
          version: asText(answered.agent_info["version"]) ?? null,
        },
      }),
  auth_methods: answered.auth_methods.map((method) => ({
    id: asText(method["id"]) ?? "",
    name: asText(method["name"]) ?? "",
    ...(typeof method["type"] === "string" ? { type: method["type"] } : {}),
  })),
  initialize: answered.raw,
});
