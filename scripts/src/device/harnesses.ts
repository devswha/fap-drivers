import type { Machine } from "./machines.ts";
import { loadRegistry } from "../core/drivers/drivers.ts";
import type { Settings } from "../core/env-secrets/env.ts";
import { asText, isRecord, type Json } from "../core/disk/files.ts";
import { Refusal, type ErrorBody } from "../core/primitives/result.ts";
import { isCapabilities, type Capabilities } from "../driver-kit/capabilities.ts";
import type { Account } from "../driver-kit/contract.ts";
import type { LoadedDriver, Rejected } from "../driver-kit/registry.ts";
import { surfacesOf } from "../driver-kit/surfaces.ts";
import {
  accountOf,
  reachedAccount,
  reachedSurface,
  surfaceRow,
  versionOf,
  type SurfaceRow,
  type Versions,
} from "./harness-surfaces.ts";
import { LOCAL } from "./reach.ts";
import type { Params } from "./client-types.ts";
import { answered, linkTo } from "../link/link.ts";
import { unavailable } from "./remote.ts";
import { onlineOnRelay, relayRoster } from "./relay-roster.ts";

export const ROUTES = ["local", "reach", "relay"] as const;
/** How a harness is run on a device: as a process here, as one there, or through the relay. */
export type HarnessRoute = (typeof ROUTES)[number];

export type { SurfaceRow } from "./harness-surfaces.ts";

/** harnesses' input as its schema types it: `account` adds each row's sign-in state. */
export type HarnessesParams = Params<"harnesses">;

export type HarnessRow = {
  readonly id: string;
  readonly label: string;
  readonly origin: "builtin" | "external";
  /** Those of the first available surface, the one a new thread would get. */
  readonly capabilities: Capabilities;
  readonly default_model?: string;
  /** The harness binary on that machine; on a `relay` row the local CLI that reaches the device. */
  readonly binary: string | null;
  /** The first line the binary prints for `--version`. */
  readonly version: string | null;
  /**
   * The binary was found; on a `relay` row, the device is also online on the relay roster.
   * Presence only: a harness found here may still need a sign-in before it can run a turn.
   */
  readonly available: boolean;
  readonly route: HarnessRoute;
  /** In the order a create tries them; absent from a machine on an older skill version. */
  readonly surfaces?: readonly SurfaceRow[];
  /** With `account: true`, when the first available surface can tell without a turn. */
  readonly account?: Account;
};

export type Harnesses = {
  readonly device: string;
  readonly harnesses: readonly HarnessRow[];
  /** Driver files that machine's registry refused. */
  readonly rejected: readonly Rejected[];
  /** Why the process harnesses of another machine are missing: its skill did not answer. */
  readonly reach_error?: ErrorBody;
  /** Why no `relay` row is available: the relay roster could not be read. */
  readonly relay_error?: string;
};

const isRelay = ({ driver }: LoadedDriver): boolean => driver.capabilities.placement === "relay";

type RelayState = { readonly online: boolean; readonly error?: string };

const relayState = async (settings: Settings, device: string): Promise<RelayState> => {
  const relay = await relayRoster(settings);
  return typeof relay === "string"
    ? { online: false, error: relay }
    : { online: onlineOnRelay(relay, device) };
};

// What this machine itself knows of a driver: each surface, where its binary is and what it
// calls itself. A `relay` harness needs nothing on the device, so its row is always this
// machine's.
const ownRow = async (
  settings: Settings,
  { driver, pin }: LoadedDriver,
  relay: RelayState,
  params: HarnessesParams,
): Promise<HarnessRow> => {
  const known = new Map<string, Promise<string | null>>();
  const versions: Versions = (binary, refresh = false) => {
    const seen = known.get(binary) ?? versionOf(settings, driver, binary, undefined, refresh);
    known.set(binary, seen);
    return seen;
  };
  const surfaces = surfacesOf(driver);
  const rows = await Promise.all(
    surfaces.map((surface) =>
      surfaceRow(
        settings,
        driver,
        surface,
        surface.capabilities.placement === "relay" && !relay.online,
        versions,
        params.refresh === true,
      ),
    ),
  );
  const at = Math.max(
    rows.findIndex((row) => row.available && !row.capabilities.interactive_terminal),
    0,
  );
  const chosen = rows[at];
  const surface = surfaces[at];
  const binary = chosen?.binary;
  const account =
    params.account === true &&
    chosen?.available === true &&
    chosen.capabilities.account === true &&
    surface !== undefined
      ? await accountOf(settings, surface, chosen)
      : undefined;
  return {
    id: driver.id,
    label: driver.label,
    origin: pin.origin,
    capabilities: chosen?.capabilities ?? driver.capabilities,
    ...(driver.default_model === undefined ? {} : { default_model: driver.default_model }),
    binary: binary ?? null,
    version: chosen?.version ?? null,
    available: chosen?.available ?? false,
    route: driver.capabilities.placement === "relay" ? "relay" : "local",
    surfaces: rows,
    ...(account === undefined ? {} : { account }),
  };
};

// A device answers with the rows of the skill version installed there, so each is checked
// before it is typed; an older version names no binary or version.
const reachedRow = (value: unknown): HarnessRow | undefined => {
  if (!isRecord(value)) return undefined;
  const id = asText(value["id"]);
  const label = asText(value["label"]);
  const capabilities = value["capabilities"];
  const available = value["available"];
  if (id === undefined || label === undefined || typeof available !== "boolean") return undefined;
  if (!isCapabilities(capabilities)) return undefined;
  const default_model = asText(value["default_model"]);
  const listed: unknown = value["surfaces"];
  const surfaces = Array.isArray(listed)
    ? listed.flatMap((entry: unknown) => reachedSurface(entry) ?? [])
    : undefined;
  const account = reachedAccount(value["account"]);
  return {
    id,
    label,
    origin: value["origin"] === "external" ? "external" : "builtin",
    capabilities,
    ...(default_model === undefined ? {} : { default_model }),
    binary: asText(value["binary"]) ?? null,
    version: asText(value["version"]) ?? null,
    available,
    route: "reach",
    ...(surfaces === undefined ? {} : { surfaces }),
    ...(account === undefined ? {} : { account }),
  };
};

const rejectedOf = (value: unknown): Rejected[] =>
  (Array.isArray(value) ? value : []).flatMap((entry: unknown) => {
    const path = isRecord(entry) ? asText(entry["path"]) : undefined;
    const reason = isRecord(entry) ? asText(entry["reason"]) : undefined;
    return path === undefined || reason === undefined ? [] : [{ path, reason }];
  });

// That machine's own `relay` rows say how it would reach a device, which is not the question
// asked of it, so they are left out.
const reachedRows = (device: string, answer: Json): HarnessRow[] => {
  const listed: unknown = answer["harnesses"];
  const rows = Array.isArray(listed) ? listed.map(reachedRow) : [];
  const known = rows.filter((row) => row !== undefined);
  if (!Array.isArray(listed) || known.length !== rows.length) {
    throw unavailable(device, `answer is not a harness list: ${JSON.stringify(answer)}`);
  }
  return known.filter((row) => row.capabilities.placement !== "relay");
};

type Reached = { readonly rows: readonly HarnessRow[]; readonly rejected: readonly Rejected[] };

// The process harnesses of another machine, as the skill there found them, or why it did not
// answer.
const reached = async (
  settings: Settings,
  device: string,
  params: HarnessesParams,
): Promise<Reached | ErrorBody> => {
  try {
    const answer = answered(await linkTo(settings, device).call("harnesses", params));
    return { rows: reachedRows(device, answer), rejected: rejectedOf(answer["rejected"]) };
  } catch (error) {
    if (error instanceof Refusal) {
      if (params.harness !== undefined && error.body.code === "invalid_arguments") {
        const { harness: wanted, ...rest } = params;
        const retry = await reached(settings, device, rest);
        return "rows" in retry
          ? { ...retry, rows: retry.rows.filter((row) => row.id === wanted) }
          : retry;
      }
      return error.body;
    }
    throw error;
  }
};

/**
 * The harnesses of one machine: every process harness with the binary and version found there
 * (asked of the skill on that machine when it is another one), and every `relay` harness with
 * whether the relay lists that machine online.
 */
export const listHarnesses = async (
  settings: Settings,
  target: Machine,
  params: HarnessesParams = {},
): Promise<Harnesses> => {
  const device = target.name;
  const { drivers, rejected } = await loadRegistry(settings);
  const selected =
    params.harness === undefined ? drivers : drivers.filter(({ pin }) => pin.id === params.harness);
  const relayed = selected.filter(isRelay);
  const relay: RelayState =
    relayed.length === 0
      ? { online: false }
      : target.relayRead
        ? { online: target.relayOnline }
        : await relayState(settings, device);
  const relay_error = relay.error === undefined ? {} : { relay_error: relay.error };
  const own = (loaded: readonly LoadedDriver[]): Promise<HarnessRow[]> =>
    Promise.all(loaded.map((each) => ownRow(settings, each, relay, params)));
  if (device === LOCAL) {
    return { device, harnesses: await own(selected), rejected, ...relay_error };
  }
  if (target.reach === undefined)
    return {
      device,
      harnesses: await own(relayed),
      rejected: [],
      reach_error: {
        code: "device_unavailable",
        message: "This machine is known only to the relay.",
        details: { reason: "relay_only" },
      },
      ...relay_error,
    };
  const [there, relays] = await Promise.all([
    reached(settings, target.reach, params),
    own(relayed),
  ]);
  if ("code" in there) {
    return { device, harnesses: relays, rejected: [], reach_error: there, ...relay_error };
  }
  return {
    device,
    harnesses: [...there.rows, ...relays],
    rejected: there.rejected,
    ...relay_error,
  };
};
