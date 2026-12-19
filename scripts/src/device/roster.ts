import type { Settings } from "../core/env.ts";
import { asText, isRecord, type Json } from "../core/files.ts";
import { deviceKey, LABEL_HOST } from "../core/origin.ts";
import { Refusal } from "../core/result.ts";
export { deviceKey } from "../core/origin.ts";
import { recordOf, type RouteChoice } from "../link/record.ts";
import { accountDevices } from "./account-devices.ts";
import { plainOf, rosterSpellings } from "./machine-drafts.ts";
import {
  loadOmoSdk,
  loadThreadSdk,
  runtimeOf,
  type OmoPlace,
  type OmoSdk,
  type ThreadSdk,
} from "./omo-runtime.ts";
import { capture, LOCAL, transportOf, type Transport } from "./reach.ts";
import { extractPayload, refusalFromTool } from "./tools-answer.ts";

/** A machine the account relay knows: an `omo` thread can run there with nothing installed. */
export type RelayDevice = {
  readonly id: string;
  readonly name: string;
  readonly online: boolean;
  readonly platform?: string;
};

export type Device = {
  readonly name: string;
  readonly state: string;
  readonly local: boolean;
  /** The relay's devices of the same name (one machine can be listed more than once). */
  readonly relay: readonly RelayDevice[];
  /**
   * The route this caller chose to the machine, as its link record keeps it (link/select.ts): a
   * pipe, or the per-call route because the skill there has no `link serve` (`reason: "old_skill"`).
   * Absent where it chose none: before its first call there, over herdr-core with no pipe
   * configured, and while OMO_HARNESS_LINK=exec keeps every call on the per-call route.
   */
  readonly route?: RouteChoice;
};

export type Devices = {
  readonly transport: Transport;
  readonly devices: readonly Device[];
  /** Why the relay roster is missing, when it is. */
  readonly relay_error?: string;
  /** Why the herdr-core roster could not be read, when it could not. */
  readonly reach_error?: string;
};

export type Relay = { readonly rows: readonly (RelayDevice & { readonly self: boolean })[] };

// The account relay is reached through omo's SDKs, and through the omo CLI (the caller's
// `bins.omo`, else `omo` on PATH) only where that omo ships no SDK.
const RELAY_CLI = "omo";

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
};

/** A machine of the reach's roster: the name the reach takes, and the host it runs on. */
export type RosterRow = { readonly name: string; readonly state: string; readonly host?: string };

// herdr-core keeps a roster, so its machines can be listed. With ssh any host you can log in to
// is a device, and only this machine is known in advance.
export const reachRoster = async (
  settings: Settings,
  signal?: AbortSignal,
): Promise<RosterRow[] | string> => {
  if (transportOf(settings) === "ssh") return [];
  const output = await capture(settings, ["hc", "machine", "ls", "--json"], undefined, signal);
  const parsed = output.exit_code === 0 ? parseJson(output.stdout) : undefined;
  if (!isRecord(parsed) || !Array.isArray(parsed["machines"])) {
    return `hc machine ls answered: ${`${output.stdout}${output.stderr}`.trim().slice(-300)}`;
  }
  const rows: unknown[] = parsed["machines"];
  return rows.flatMap((row) => {
    if (!isRecord(row)) return [];
    const name = asText(row["name"]);
    const host = asText(row["host"]);
    const state = asText(row["state"]) ?? "unknown";
    return name === undefined ? [] : [{ name, state, ...(host === undefined ? {} : { host }) }];
  });
};

const relayRow = (row: unknown) => {
  if (!isRecord(row)) return [];
  const id = asText(row["id"]);
  const name = asText(row["name"]);
  if (id === undefined || name === undefined) return [];
  const platform = asText(row["platform"]);
  return [
    {
      id,
      name,
      online: row["online"] === true,
      self: row["self"] === true,
      ...(platform === undefined ? {} : { platform }),
    },
  ];
};

// One relay CLI command's JSON answer, or why there is none: a failing relay is reported, not thrown.
const askRelay = async (
  settings: Settings,
  args: readonly string[],
  signal?: AbortSignal,
): Promise<{ readonly json: unknown } | string> => {
  const cli = settings.bins[RELAY_CLI] ?? RELAY_CLI;
  const output = await capture(settings, [cli, ...args], undefined, signal).catch(
    (error: unknown) => {
      if (error instanceof Refusal) return error.message;
      throw error;
    },
  );
  if (typeof output === "string") return output;
  const json = output.exit_code === 0 ? parseJson(output.stdout) : undefined;
  if (json !== undefined) return { json };
  const said = `${output.stdout}${output.stderr}`.trim().slice(-300);
  return `omo ${args.slice(0, 2).join(" ")} answered: ${said}`;
};

// The omo SDKs this machine's omo ships (5.1.83 and later): loaded per read, closed after it.
const withSdks = async <T>(
  settings: Settings,
  read: (omo: OmoSdk, threads: ThreadSdk) => Promise<T>,
): Promise<T | undefined> => {
  const place: OmoPlace = {
    env: settings.env,
    lookup: settings.env,
    home: settings.home,
    cwd: settings.workspace,
    binary: settings.bins[RELAY_CLI] ?? RELAY_CLI,
  };
  const runtime = await runtimeOf(place);
  const omo = runtime === undefined ? undefined : await loadOmoSdk(place, runtime);
  const threads = runtime === undefined ? undefined : await loadThreadSdk(place, runtime);
  try {
    return omo === undefined || threads === undefined ? undefined : await read(omo, threads);
  } finally {
    omo?.close();
    await threads?.dispose();
  }
};

const cut = <T>(signal: AbortSignal | undefined): Promise<T | string> =>
  new Promise((resolve) => {
    signal?.addEventListener("abort", () => resolve("The relay did not answer in time."), {
      once: true,
    });
  });

const reported = <T>(read: Promise<T>): Promise<T | string> =>
  read.catch((error: unknown) => {
    if (error instanceof Refusal) return error.message;
    throw error;
  });

/**
 * The relay's devices, or why they could not be read: the omo SDK's `devices.list`, with each
 * device's presence from the thread SDK (account-devices.ts). An omo without the SDKs (before
 * 5.1.83) is asked with the CLI verb they stand for, `omo remote devices`.
 */
export const relayRoster = async (
  settings: Settings,
  signal?: AbortSignal,
): Promise<Relay | string> => {
  const read = withSdks(settings, async (omo, threads) => ({
    rows: await accountDevices(omo, threads.port),
  }));
  const answer = await Promise.race([reported(read), cut<Relay>(signal)]);
  if (answer !== undefined) return answer;
  const said = await askRelay(settings, ["remote", "devices", "--json"], signal);
  if (typeof said === "string") return said;
  if (!Array.isArray(said.json)) return `omo remote devices answered: not a list of devices`;
  return { rows: said.json.flatMap(relayRow) };
};

const EVERY_STATE = ["running", "idle", "inactive", "archived"] as const;

/**
 * Every omo thread of the account in every workspace and state, or why the relay did not say:
 * the thread SDK's list; `omo thread list` only on an omo without the SDK.
 */
export const relayThreads = async (
  settings: Settings,
  signal?: AbortSignal,
): Promise<readonly Json[] | string> => {
  const read = withSdks(settings, async (_omo, threads) =>
    extractPayload(await threads.port.thread_list({ all_scope: true, state: EVERY_STATE })),
  );
  const listed = await Promise.race([reported(read), cut<Json | undefined>(signal)]);
  if (typeof listed === "string") return listed;
  const json: unknown =
    listed !== undefined
      ? listed
      : await askRelay(
          settings,
          ["thread", "list", "--all-scope", "--state", EVERY_STATE.join(","), "--json"],
          signal,
        ).then((said) => (typeof said === "string" ? said : said.json));
  if (typeof json === "string") return json;
  if (isRecord(json) && json["kind"] === "error")
    return refusalFromTool("thread_list", json).message;
  const threads = isRecord(json) && json["kind"] === "ok" ? json["threads"] : undefined;
  if (!Array.isArray(threads)) return `omo thread list answered: no thread list`;
  return threads.filter(isRecord);
};

/** True when the relay lists `device` (an id or a name; `local` is this machine's row) online. */
export const onlineOnRelay = (relay: Relay, device: string): boolean =>
  relay.rows.some(
    (row) => row.online && (device === LOCAL ? row.self : row.id === device || row.name === device),
  );

const strip = ({ id, name, online, platform }: RelayDevice): RelayDevice => ({
  id,
  name,
  online,
  ...(platform === undefined ? {} : { platform }),
});

/**
 * The machines this SDK can place a thread on: the reach's roster and the relay's, merged by
 * machine id (`deviceKey`), so a relay device listed under another case or a label naming its
 * host joins the roster row of that machine. `signal` ends the roster reads early; a cut read is
 * reported as that roster's error.
 */
export const listDevices = async (settings: Settings, signal?: AbortSignal): Promise<Devices> => {
  const transport = transportOf(settings);
  const [roster, relay] = await Promise.all([
    reachRoster(settings, signal),
    relayRoster(settings, signal),
  ]);
  const listed = devicesFrom(transport, roster, relay);
  const chosen = settings.env["OMO_HARNESS_LINK"] !== "exec";
  const devices = await Promise.all(
    listed.devices.map(async (device) => {
      const route = device.local || !chosen ? undefined : await routeTo(settings, device.name);
      return route === undefined ? device : { ...device, route };
    }),
  );
  return { ...listed, devices };
};

// The route this caller's link record keeps for `name`. A name the reach does not take (a relay
// label) has no record: recordOf refuses it, and that machine has no route of this caller's.
const routeTo = async (settings: Settings, name: string): Promise<RouteChoice | undefined> => {
  try {
    return (await recordOf(settings.stateDir, name))?.route;
  } catch (error) {
    if (error instanceof Refusal) return undefined;
    throw error;
  }
};

export const devicesFrom = (
  transport: Transport,
  roster: readonly RosterRow[] | string,
  relay: Relay | string,
): Devices => {
  const reached = typeof roster === "string" ? [] : roster;
  const rows = typeof relay === "string" ? [] : relay.rows;
  const others = rows.filter((row) => !row.self);
  // A label is its host's; a plain relay name is only itself, as written (machine-drafts.ts).
  const keyOf = (name: string): string => (LABEL_HOST.test(name) ? deviceKey(name) : plainOf(name));
  const of = (key: string) => others.filter((row) => keyOf(row.name) === key).map(strip);
  const here: Device = {
    name: LOCAL,
    state: "connected",
    local: true,
    relay: rows.filter((row) => row.self).map(strip),
  };
  const spelled = rosterSpellings(reached);
  const plainNames = (machine: RosterRow): string[] => spelled(machine).written.map(plainOf);
  const known = new Set(reached.flatMap(plainNames));
  const relayOnly = [...new Set(others.map((row) => keyOf(row.name)))].filter(
    (key) => !known.has(key),
  );
  const devices: Device[] = [
    here,
    ...reached.map((machine) => ({
      ...machine,
      local: false,
      relay: others.filter((row) => plainNames(machine).includes(keyOf(row.name))).map(strip),
    })),
    ...relayOnly.map((key) => {
      const relayed = of(key);
      // A plain host name reads better than a label for the same machine.
      const shown = relayed.find((row) => !LABEL_HOST.test(row.name)) ?? relayed[0];
      return {
        name: shown?.name ?? key,
        state: relayed.some((row) => row.online) ? "online" : "offline",
        local: false,
        relay: relayed,
      };
    }),
  ];
  return {
    transport,
    devices,
    ...(typeof relay === "string" ? { relay_error: relay } : {}),
    ...(typeof roster === "string" ? { reach_error: roster } : {}),
  };
};
