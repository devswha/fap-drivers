import { acp, isRecord, type AcpVersion, type HarnessRow, type Json } from "../../../sdk.ts";

// `initialize` on the face (plan 5.8): the face serves v1 and v2 and answers the highest at or
// below the version asked, or -32022 naming both. Its capabilities are the harness's: for a harness
// on the ACP wire whose probe answered on the same version, the agent's own capability objects
// with their `_meta`, given back at the same paths (R01); for any other, what the face itself can
// do for that harness. Sessions are listed, loaded, resumed, closed and deleted by the face for
// every harness, since each is a thread; the content blocks are the harness's own.

export const SUPPORTED = [1, 2] as const;

export const INFO = { name: "fap-drivers", version: "1" } as const;

/** What the editor said of itself, kept for the session it creates. */
export type Editor = {
  readonly version: AcpVersion;
  readonly capabilities: Json;
  readonly info?: Json;
};

export const negotiate = (params: Json): Editor => {
  const asked = params["protocolVersion"];
  if (typeof asked !== "number" || !Number.isInteger(asked))
    throw new acp.RpcRefusal(acp.ERRORS.invalid_params, "protocolVersion must be an integer.");
  const chosen = SUPPORTED.filter((version) => version <= asked).at(-1);
  if (chosen === undefined)
    throw new acp.RpcRefusal(
      acp.ERRORS.unsupported_version,
      `ACP version ${asked} is not supported.`,
      { requested: asked, supported: [...SUPPORTED] },
    );
  const version = chosen === 2 ? "v2" : "v1";
  const capabilities = params[version === "v1" ? "clientCapabilities" : "capabilities"];
  const info = params[version === "v1" ? "clientInfo" : "info"];
  return {
    version,
    capabilities: isRecord(capabilities) ? capabilities : {},
    ...(isRecord(info) ? { info } : {}),
  };
};

type Surface = NonNullable<HarnessRow["surfaces"]>[number];

/** The surface a session of this face runs on: the one named, else the first available. */
export const surfaceOf = (row: HarnessRow, wanted?: string): Surface | undefined =>
  row.surfaces?.find((surface) =>
    wanted === undefined
      ? surface.available && !surface.capabilities.interactive_terminal
      : surface.id === wanted,
  );

const probedOn = (surface: Surface | undefined, version: AcpVersion): Json | undefined => {
  const facts = surface?.acp;
  const answer = facts?.["initialize"];
  return facts?.["surface_version"] === version && isRecord(answer) ? answer : undefined;
};

const promptOf = (row: HarnessRow, surface: Surface | undefined): Json => {
  const content = (surface?.capabilities ?? row.capabilities).content ?? [];
  return {
    image: content.includes("image"),
    audio: content.includes("audio"),
    embeddedContext: content.includes("resource"),
  };
};

const ownCapabilities = (version: AcpVersion, prompt: Json): Json =>
  version === "v1"
    ? {
        loadSession: true,
        promptCapabilities: prompt,
        mcpCapabilities: { http: false, sse: false },
        sessionCapabilities: { list: {}, close: {}, resume: {}, delete: {} },
      }
    : { session: { prompt, delete: {} } };

export const initializeAnswer = (
  version: AcpVersion,
  row: HarnessRow,
  surface: Surface | undefined,
): Json => {
  const probed = probedOn(surface, version);
  const field = version === "v1" ? "agentCapabilities" : "capabilities";
  const own = probed?.[field];
  const capabilities = isRecord(own) ? own : ownCapabilities(version, promptOf(row, surface));
  const methods = probed?.["authMethods"];
  const info = { ...INFO, title: row.label };
  return {
    protocolVersion: version === "v1" ? 1 : 2,
    [version === "v1" ? "agentInfo" : "info"]: info,
    [field]: capabilities,
    authMethods: Array.isArray(methods) ? methods : [],
  };
};
