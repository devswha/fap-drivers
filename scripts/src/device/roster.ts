import type { Settings } from "../core/env.ts";
import { asText, isRecord, type Json } from "../core/files.ts";
import { hostId } from "../core/origin.ts";
import { Refusal } from "../core/result.ts";
import { capture, LOCAL, transportOf, type Transport } from "./reach.ts";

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

// The account relay is reached through the omo CLI: the caller's `bins.omo`, else `omo` on PATH.
const RELAY_CLI = "omo";

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
};

// herdr-core keeps a roster, so its machines can be listed. With ssh any host you can log in to
// is a device, and only this machine is known in advance.
const reachRoster = async (settings: Settings, transport: Transport, signal?: AbortSignal) => {
  if (transport === "ssh") return [];
  const output = await capture(settings, ["hc", "machine", "ls", "--json"], undefined, signal);
  const parsed = output.exit_code === 0 ? parseJson(output.stdout) : undefined;
  if (!isRecord(parsed) || !Array.isArray(parsed["machines"])) {
    return `hc machine ls answered: ${`${output.stdout}${output.stderr}`.trim().slice(-300)}`;
  }
  const rows: unknown[] = parsed["machines"];
  return rows.flatMap((row) => {
    const name = isRecord(row) ? asText(row["name"]) : undefined;
    const state = isRecord(row) ? asText(row["state"]) : undefined;
    return name === undefined ? [] : [{ name, state: state ?? "unknown" }];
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

/** The relay's devices, or why they could not be read. */
export const relayRoster = async (
  settings: Settings,
  signal?: AbortSignal,
): Promise<Relay | string> => {
  const answer = await askRelay(settings, ["remote", "devices", "--json"], signal);
  if (typeof answer === "string") return answer;
  if (!Array.isArray(answer.json)) return `omo remote devices answered: not a list of devices`;
  return { rows: answer.json.flatMap(relayRow) };
};

const EVERY_STATE = "running,idle,inactive,archived";

/** Every omo thread of the account in every workspace and state, or why the relay did not say. */
export const relayThreads = async (
  settings: Settings,
  signal?: AbortSignal,
): Promise<readonly Json[] | string> => {
  const args = ["thread", "list", "--all-scope", "--state", EVERY_STATE, "--json"];
  const answer = await askRelay(settings, args, signal);
  if (typeof answer === "string") return answer;
  const { json } = answer;
  const threads = isRecord(json) && json["kind"] === "ok" ? json["threads"] : undefined;
  if (!Array.isArray(threads)) return `omo thread list answered: no thread list`;
  return threads.filter(isRecord);
};

// A relay label such as `omo CLI on <host>.local` names the host it runs on.
const LABEL_HOST = / on (\S+)$/;

/** The machine id a device name stands for: the host a relay label names, else the name itself. */
export const deviceKey = (name: string): string => hostId(LABEL_HOST.exec(name)?.[1] ?? name);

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
    reachRoster(settings, transport, signal),
    relayRoster(settings, signal),
  ]);
  const reached = typeof roster === "string" ? [] : roster;
  const rows = typeof relay === "string" ? [] : relay.rows;
  const others = rows.filter((row) => !row.self);
  const of = (key: string) => others.filter((row) => deviceKey(row.name) === key).map(strip);
  const here: Device = {
    name: LOCAL,
    state: "connected",
    local: true,
    relay: rows.filter((row) => row.self).map(strip),
  };
  const known = new Set(reached.map((machine) => deviceKey(machine.name)));
  const relayOnly = [...new Set(others.map((row) => deviceKey(row.name)))].filter(
    (key) => !known.has(key),
  );
  const devices: Device[] = [
    here,
    ...reached.map((machine) => ({ ...machine, local: false, relay: of(deviceKey(machine.name)) })),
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
