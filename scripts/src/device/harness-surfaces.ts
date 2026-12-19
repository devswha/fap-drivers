import { signalGroup } from "../core/child.ts";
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
// leaves a helper behind costs the timeout and nothing more.
export const versionOf = async (
  settings: Settings,
  driver: Driver,
  binary: string,
): Promise<string | null> => {
  const child = startProbe(settings, driver, binary);
  if (child === undefined) return null;
  const timer = setTimeout(() => {
    signalGroup(child.pid, "SIGKILL");
  }, VERSION_TIMEOUT_MS);
  try {
    const [stdout, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
    if (code !== 0) return null;
    const line = stdout.split("\n", 1)[0]?.trim() ?? "";
    return line === "" ? null : line;
  } finally {
    clearTimeout(timer);
    signalGroup(child.pid, "SIGKILL");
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
): Promise<SurfaceRow> => {
  const { binary, usable } = await probeSurface(settings, driver, surface);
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
    capabilities: surface.capabilities,
    ...(binary === undefined ? {} : { binary }),
    ...(version === null ? {} : { version }),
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
  return { id, label, available, capabilities, ...Object.fromEntries(optional) };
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
