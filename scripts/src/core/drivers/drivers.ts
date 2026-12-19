import { isBorrowed, borrowedSurface } from "../../bridges/borrowed-terminal.ts";
import { probeAction } from "./probe-actions.ts";
import { maskText } from "../redaction/redact.ts";
import type {
  Driver,
  Host,
  Probe,
  ThreadContext,
  Surface,
  Usable,
} from "../../driver-kit/contract.ts";
import { hiddenValues } from "../env-secrets/mcp-servers.ts";
import { kit } from "../../driver-kit/kit.ts";
import {
  loadDrivers,
  loadPinned,
  type LoadedDriver,
  type Registry,
} from "../../driver-kit/registry.ts";
import { findSurface, legacySurface, onSurface, surfacesOf } from "../../driver-kit/surfaces.ts";
import { threadContext } from "./context.ts";
import { checkPublication } from "../redaction/publication.ts";
import {
  agentCallHost,
  handedEnv,
  handedHost,
  handedSecretNames,
  harnessBinary,
  hostOf,
  type Settings,
} from "../env-secrets/env.ts";
import { Refusal } from "../primitives/result.ts";
import { threadPath, type ThreadRecord } from "../thread-store/store.ts";

export const loadRegistry = (settings: Settings): Promise<Registry> =>
  loadDrivers({ kit, env: settings.env, home: settings.home });

/** This machine's driver for a harness id, when it has one. */
export const knownDriver = async (
  settings: Settings,
  harness: string | undefined,
): Promise<LoadedDriver | undefined> =>
  (await loadRegistry(settings)).drivers.find(
    (loaded) => harness !== undefined && loaded.pin.id === harness,
  );

export const findDriver = async (
  settings: Settings,
  harness: string | undefined,
): Promise<LoadedDriver> => {
  const found = await knownDriver(settings, harness);
  if (found !== undefined) return found;
  const ids = (await loadRegistry(settings)).drivers.map((loaded) => loaded.pin.id);
  throw new Refusal(
    "invalid_arguments",
    harness === undefined || harness === ""
      ? `harness is required: one of ${ids.join(", ")}.`
      : `No harness "${harness}": one of ${ids.join(", ")}.`,
    { next_action: "Call harnesses() and pass one row's id.", details: { harnesses: ids } },
  );
};

// Only the local owner can create this record. Keep it out of surface
// selection and ensure even a lost binding never falls back to a launch.
function recordedSurface(record: ThreadRecord, driver: Driver) {
  const id = record.surface ?? legacySurface(driver);
  if (!isBorrowed(record)) return findSurface(driver, id);
  const interactive = findSurface(driver, "terminal-interactive");
  return interactive?.capabilities.interactive_terminal ? borrowedSurface(interactive) : undefined;
}

/**
 * The surface a thread runs on: the one recorded at create, else the driver's legacy one, with the
 * capabilities its probe granted at create when it probes.
 */
export const threadSurface = (record: ThreadRecord, driver: Driver): Surface => {
  const id = record.surface ?? legacySurface(driver);
  const found = recordedSurface(record, driver);
  if (found !== undefined) return withRecorded(record, found);
  throw new Refusal("driver_changed", `The ${record.harness} driver has no surface "${id}".`, {
    next_action: "Create a new thread.",
    details: { reason: "surface_missing", surface: id },
  });
};

const withRecorded = (record: ThreadRecord, surface: Surface): Surface =>
  record.capabilities === undefined ? surface : { ...surface, capabilities: record.capabilities };

export type OnSurface = { readonly driver: Driver; readonly surface: Surface };

/**
 * The one resolver from a thread record to what runs it: the driver it was created with, never
 * another one under the same id, as its recorded surface runs it. A thread never moves to
 * another surface, so every path that takes a thread's driver comes through here.
 */
export const pinnedSurface = async (
  record: ThreadRecord,
  builtin_dir?: string,
): Promise<OnSurface | { readonly reason: string }> => {
  const pinned = await loadPinned(record.driver, kit, builtin_dir);
  if (!("driver" in pinned)) return pinned;
  const found = recordedSurface(record, pinned.driver);
  if (found === undefined) return { reason: `no surface "${record.surface ?? ""}"` };
  const surface = withRecorded(record, found);
  return { driver: onSurface(pinned.driver, surface), surface };
};

export const threadOnSurface = async (record: ThreadRecord): Promise<OnSurface> => {
  const pinned = await loadPinned(record.driver, kit);
  if ("driver" in pinned) {
    const surface = threadSurface(record, pinned.driver);
    return { driver: onSurface(pinned.driver, surface), surface };
  }
  throw new Refusal("driver_changed", `The ${record.harness} driver cannot be loaded.`, {
    next_action: "Restore the driver file or create a new thread.",
    details: { reason: pinned.reason },
  });
};

export const threadDriver = async (record: ThreadRecord): Promise<Driver> =>
  (await threadOnSurface(record)).driver;

/**
 * A thread on a shared-server surface runs its turns only for a client made without env: a
 * runner starts with the sending client's env, which that server never sees. Refused before a
 * turn is queued, a runner started or a socket opened; the thread keeps its surface.
 */
export const requireSharedEnv = async (settings: Settings, record: ThreadRecord): Promise<void> => {
  if (!settings.env_given) return;
  const { surface } = await threadOnSurface(record);
  if (surface.shared_server !== true) return;
  throw new Refusal(
    "unsupported",
    `Thread ${record.thread} runs on the shared server surface "${surface.id}", which a client given env cannot reach.`,
    {
      next_action: "Send from a client made without env: connect() with no env option.",
      details: { reason: "env_not_shared", surface: surface.id },
    },
  );
};

/**
 * Whether a surface can run here now: its binary (the caller's `bins` entry first) and its check,
 * and for a surface that asks its agent (Surface.probe), what it answered.
 */
export type Probed = { readonly binary?: string; readonly usable: Usable; readonly probe?: Probe };

export const probeSurface = async (
  settings: Settings,
  driver: Driver,
  surface: Surface,
  refresh = false,
): Promise<Probed> => {
  // A client given env never reaches a shared server: no hook of such a surface is even asked.
  if (surface.shared_server === true && settings.env_given) {
    return {
      usable: {
        ok: false,
        reason: "env_not_shared",
        next_action: "Use a client made without env: connect() with no env option.",
      },
    };
  }
  const host = hostOf(settings);
  const binary = settings.bins[driver.id] ?? surface.locate(host);
  if (binary === undefined) {
    return {
      usable: {
        ok: false,
        reason: "not_located",
        next_action: `Install ${driver.label} and sign in once interactively, or pass bins["${driver.id}"].`,
      },
    };
  }
  const check = surface.usable;
  checkPublication(binary);
  const usable =
    check === undefined
      ? { ok: true as const }
      : await check(host, binary, { env_given: settings.env_given });
  if (!usable.ok || surface.probe === undefined) return { binary, usable };
  try {
    return { binary, usable, probe: await surface.probe(host, binary, refresh) };
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    const probe_error = maskText(
      Object.values(driver.hidden_env ?? {}),
      Bun.stripANSI(error.message),
    );
    return {
      binary,
      usable: {
        ok: false,
        reason: "probe_failed",
        probe_error,
        next_action: probeAction(probe_error),
      },
    };
  }
};

/** The surface as its probe found it on this machine: its capabilities replaced by what it answered. */
export const asProbed = (surface: Surface, probed: Probed): Surface =>
  probed.probe === undefined ? surface : { ...surface, capabilities: probed.probe.capabilities };

// A `listed` harness runs only the models it names; a `free` one takes any name. A name that is
// no listed id is resolved as a case-insensitive fragment of one id or label.
export const checkModel = async (
  settings: Settings,
  driver: Driver,
  model: string,
): Promise<string> => {
  if (driver.capabilities.interactive_terminal && model !== "native") {
    throw new Refusal("unsupported", "Choose the model in the interactive terminal.");
  }
  if (driver.capabilities.models === "free") return model;
  if (driver.models === undefined) {
    throw new TypeError(`the ${driver.id} driver lists models but has no models function`);
  }
  const listed = await driver.models(hostOf(settings), harnessBinary(settings, driver));
  if (listed.some((entry) => entry.id === model)) return model;
  const needle = model.toLowerCase();
  const hits = listed.filter(
    (entry) =>
      entry.id.toLowerCase().includes(needle) || entry.label?.toLowerCase().includes(needle),
  );
  const [first] = hits;
  if (first !== undefined && hits.length === 1) return first.id;
  if (hits.length > 1) {
    throw new Refusal("model_ambiguous", `"${model}" matches ${hits.length} models.`, {
      next_action: "Pass one of the candidate ids.",
      details: { candidates: hits.map((entry) => entry.id) },
    });
  }
  const available = listed.map((entry) => entry.id);
  throw new Refusal("model_not_found", `The ${driver.id} harness has no model "${model}".`, {
    next_action: `Use one of: ${available.join(", ")}.`,
    details: { available },
  });
};

/** What a driver hook is handed about a thread, as a runner would open it now. */
export const hookContext = async (
  settings: Settings,
  record: ThreadRecord,
  driver: Driver,
): Promise<ThreadContext> =>
  threadContext(threadPath(settings.stateDir, record.thread), record, {
    binary: harnessBinary(settings, driver, record.binary),
    env: handedHost(settings).env,
    hide: hiddenValues(handedEnv(settings), handedSecretNames(settings)),
    handed: handedEnv(settings),
  });

/**
 * Where a harness's model list is read: the first surface usable for this client that has a
 * models function, whatever its capabilities.models says (that only decides whether names are
 * checked at create). An unusable surface is never asked, so a shared server a client may not
 * reach is never opened; otherwise each surface's reason.
 */
export type ModelSource =
  | { readonly driver: Driver; readonly binary: string; readonly host: Host }
  | { readonly reasons: readonly { readonly id: string; readonly reason: string }[] };

export const modelSurface = async (settings: Settings, driver: Driver): Promise<ModelSource> => {
  const reasons: { id: string; reason: string }[] = [];
  for (const surface of surfacesOf(driver)) {
    if (surface.models === undefined) {
      reasons.push({ id: surface.id, reason: "models_unlisted" });
      continue;
    }
    const probed = await probeSurface(settings, driver, surface);
    const { binary, usable } = probed;
    // A probing surface lists models only when its agent's answer granted them.
    if (usable.ok && probed.probe !== undefined && probed.probe.capabilities.models !== "listed") {
      reasons.push({ id: surface.id, reason: "models_unlisted" });
      continue;
    }
    if (usable.ok && binary !== undefined)
      return {
        driver: onSurface(driver, surface),
        binary,
        host: agentCallHost(settings, probed.probe),
      };
    reasons.push({ id: surface.id, reason: usable.ok ? "not_located" : usable.reason });
  }
  return { reasons };
};
