// This SDK's host settings are FAP_DRIVERS_*. Before the rename they were OMO_HARNESS_*, and for
// one release this module is the only place that still reads those: a name set alone under its
// old spelling works and warns once per process; with both set the new one wins. Every other
// module asks `hostSetting` and never names the old prefix itself.

const PREFIX = "FAP_DRIVERS_";
const OLD_PREFIX = "OMO_HARNESS_";
const MCP = "MCP_";

const NAMES = [
  "FAP_DRIVERS_STATE",
  "FAP_DRIVERS_LINK",
  "FAP_DRIVERS_THREAD",
  "FAP_DRIVERS_MACHINE",
  "FAP_DRIVERS_SERVE_TOKEN",
  "FAP_DRIVERS_VIA",
  "FAP_DRIVERS_SKILL_ROOTS",
  "FAP_DRIVERS_MEMORY_ROOT",
  "FAP_DRIVERS_ENV_CHECK_NAMES",
  "FAP_DRIVERS_PATH",
  "FAP_DRIVERS_WORKSPACE",
  "FAP_DRIVERS_TRANSPORT",
  "FAP_DRIVERS_RESCAN_MS",
  "FAP_DRIVERS_LINK_STRICT",
  "FAP_DRIVERS_CLAUDE_SDK",
  "FAP_DRIVERS_ACCESS_CONFIG",
  "FAP_DRIVERS_RELAY_POLL_MS",
  "FAP_DRIVERS_PROC",
  "FAP_DRIVERS_POINTER_RESCAN_MS",
  "FAP_DRIVERS_OMO_RUNTIME",
  "FAP_DRIVERS_KILL_AFTER_MS",
] as const;
export type HostName = (typeof NAMES)[number];

/** The prefix of the names thread_create mints for an MCP server's secrets. */
export const MCP_PREFIX = `${PREFIX}${MCP}`;

const oldName = (name: HostName): string =>
  name === "FAP_DRIVERS_PATH"
    ? `${OLD_PREFIX}DRIVERS`
    : `${OLD_PREFIX}${name.slice(PREFIX.length)}`;

/** A name of this SDK's settings, under either spelling: it describes the machine it is set on. */
export const isHostName = (key: string): boolean =>
  key.startsWith(PREFIX) || key.startsWith(OLD_PREFIX);

/** A minted MCP secret name; a thread created before the rename recorded the old prefix. */
export const isMcpName = (key: string): boolean =>
  key.startsWith(MCP_PREFIX) || key.startsWith(`${OLD_PREFIX}${MCP}`);

/** The skill's folder name before the rename: an older install still uses it, and never hands it on. */
export const OLD_SKILL = "omo-harness";

/** The ref an older skill's install script fetches from a shipped bundle, carried beside the new one. */
export const OLD_SHIPPED = "refs/omo-harness/install";

type Env = Readonly<Record<string, string | undefined>>;

// Names a child or another machine is handed under both spellings for one release, since a skill
// one release older reads only the old one there.
const HANDED_BOTH: readonly HostName[] = [
  "FAP_DRIVERS_THREAD",
  "FAP_DRIVERS_MACHINE",
  "FAP_DRIVERS_VIA",
];

export const handedBoth = (
  env: Readonly<Partial<Record<HostName, string>>>,
): Record<string, string> => {
  const both: Record<string, string> = { ...env };
  for (const name of HANDED_BOTH) {
    const value = env[name];
    if (value !== undefined) both[oldName(name)] = value;
  }
  return both;
};

export const hostNames = (warn: (line: string) => void) => {
  const warned = new Set<string>();
  const setting = (env: Env, name: HostName): string | undefined => {
    const set = env[name];
    if (set !== undefined) return set;
    const old = oldName(name);
    const legacy = env[old];
    if (legacy !== undefined && !warned.has(old)) {
      warned.add(old);
      warn(`fap-drivers: ${old} is read for one more release; set ${name} instead.`);
    }
    return legacy;
  };
  return { setting };
};

export const hostSetting = hostNames((line) => console.error(line)).setting;

/** `export NAME=value ...; ` for a command run on another machine, which may run an older skill. */
export const shellExports = (env: Readonly<Partial<Record<HostName, string>>>): string =>
  `export ${Object.entries(handedBoth(env))
    .map(([name, value]) => `${name}=${value}`)
    .join(" ")}; `;
