import { endGroup, systemProcesses, type Processes } from "../core/child.ts";
import { probeSurface } from "../core/drivers.ts";
import { childEnv, hostOf, type Settings } from "../core/env.ts";
import { asText, hasCode, isRecord } from "../core/files.ts";
import { isCapabilities, type Capabilities } from "../driver/capabilities.ts";
import type { Account, Driver, Surface } from "../driver/contract.ts";

// One surface of a harness as a machine has it: located, usable, its version and sign-in.

/** One way that machine can run a harness, and why it cannot when it cannot. */
export type SurfaceRow = {
  readonly id: string;
  readonly label: string;
  readonly available: boolean;
  readonly reason?: string;
  readonly next_action?: string;
  readonly capabilities: Capabilities;
  readonly binary?: string;
  readonly version?: string;
  /** What an ACP agent's `initialize` answered: its name and version, the protocol, its auth methods. */
  readonly acp?: Readonly<Record<string, unknown>>;
};

const VERSION_TIMEOUT_MS = 5_000;

const startProbe = (settings: Settings, driver: Driver, binary: string) => {
  try {
    return Bun.spawn([binary, "--version"], {
      env: childEnv(settings.env, { scrub: driver.scrub_env ?? [] }),
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
      detached: true,
    });
  } catch (error) {
    // A script its interpreter runs may not start by itself; it then names no version.
    if (["ENOENT", "EACCES", "ENOEXEC"].some((code) => hasCode(error, code))) return undefined;
    throw error;
  }
};

// The probe leads its own process group, which is ended with it, so a binary that hangs or
// leaves a helper behind costs the timeout and nothing more. A timeout whose signal is refused
// fails the call: the probe may still be running.
export const versionOf = async (
  settings: Settings,
  driver: Driver,
  binary: string,
  processes: Processes = systemProcesses,
): Promise<string | null> => {
  const child = startProbe(settings, driver, binary);
  if (child === undefined) return null;
  const { promise: unstoppable, reject } = Promise.withResolvers<never>();
  const timer = setTimeout(() => {
    endGroup(child.pid, "SIGKILL", processes).catch(reject);
  }, VERSION_TIMEOUT_MS);
  try {
    const [stdout, code] = await Promise.race([
      Promise.all([new Response(child.stdout).text(), child.exited]),
      unstoppable,
    ]);
    if (code !== 0) return null;
    const line = stdout.split("\n", 1)[0]?.trim() ?? "";
    return line === "" ? null : line;
  } finally {
    clearTimeout(timer);
    await endGroup(child.pid, "SIGKILL", processes);
  }
};

export type Versions = (binary: string) => Promise<string | null>;

export const surfaceRow = async (
  settings: Settings,
  driver: Driver,
  surface: Surface,
  /** A `relay` surface whose device the relay does not list online. */
  offline: boolean,
  versions: Versions,
  refresh = false,
): Promise<SurfaceRow> => {
  const { binary, usable, probe } = await probeSurface(settings, driver, surface, refresh);
  const version = binary === undefined ? null : await versions(binary);
  const problem = usable.ok
    ? offline
      ? { reason: "device_offline" }
      : {}
    : {
        reason: usable.reason,
        ...(usable.next_action === undefined ? {} : { next_action: usable.next_action }),
      };
  return {
    id: surface.id,
    label: surface.label,
    available: usable.ok && !offline,
    ...problem,
    capabilities: probe?.capabilities ?? surface.capabilities,
    ...(binary === undefined ? {} : { binary }),
    ...(version === null ? {} : { version }),
    ...(probe?.acp === undefined ? {} : { acp: probe.acp }),
  };
};

// A failed check is reported in the row it was asked for, never thrown over the whole list.
export const accountOf = async (
  settings: Settings,
  surface: Surface,
  binary: string,
): Promise<Account | undefined> => {
  const read = surface.account;
  if (read === undefined) return undefined;
  try {
    return await read(hostOf(settings), binary);
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    return { signed_in: false, detail: `the sign-in check failed: ${error.message}` };
  }
};

export const reachedSurface = (value: unknown): SurfaceRow | undefined => {
  if (!isRecord(value)) return undefined;
  const id = asText(value["id"]);
  const label = asText(value["label"]);
  const available = value["available"];
  const capabilities = value["capabilities"];
  if (id === undefined || label === undefined || typeof available !== "boolean") return undefined;
  if (!isCapabilities(capabilities)) return undefined;
  const optional = ["reason", "next_action", "binary", "version"].flatMap((key) => {
    const text = asText(value[key]);
    return text === undefined ? [] : [[key, text] as const];
  });
  const acp = isRecord(value["acp"]) ? { acp: value["acp"] } : {};
  return { id, label, available, capabilities, ...Object.fromEntries(optional), ...acp };
};

export const reachedAccount = (value: unknown): Account | undefined => {
  if (!isRecord(value) || typeof value["signed_in"] !== "boolean") return undefined;
  const kind = asText(value["kind"]);
  const detail = asText(value["detail"]);
  return {
    signed_in: value["signed_in"],
    ...(kind === undefined ? {} : { kind }),
    ...(detail === undefined ? {} : { detail }),
  };
};
