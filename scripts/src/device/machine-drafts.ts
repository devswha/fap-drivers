import { hostname } from "node:os";
import type { Settings } from "../core/env.ts";
import { deviceKey, LABEL_HOST, machineId } from "../core/origin.ts";
import type { Relay, RelayDevice, RosterRow } from "./roster.ts";

// The machines a name is resolved among (device/machines.ts), drafted from this machine's names,
// the reach roster and the account relay's devices.

export type RelayRow = RelayDevice & { readonly self: boolean };

/** This machine's machine ids, and those of them that are host names (whose aliases count). */
export type SelfNames = {
  readonly names: readonly string[];
  readonly hosts: readonly string[];
  /** The machine id this machine prints in its node ids; written so, it names this machine. */
  readonly printed?: string;
};

export type Draft = {
  readonly kind: "here" | "device";
  readonly key: string;
  readonly row?: string;
  readonly names: Set<string>;
  /** Its roster names and hosts as written (ignoring case and `.local`): a relay name joins by these. */
  readonly plain?: ReadonlySet<string>;
  readonly hosts: Set<string>;
  readonly rows: RelayRow[];
};

export const shortOf = (id: string): string => id.split(".")[0] ?? id;

export const shortsOf = (hosts: Iterable<string>): Set<string> =>
  new Set([...hosts].filter((host) => host.includes(".")).map(shortOf));

/**
 * This machine's names: its id in node ids, its host name, its OMO_HARNESS_MACHINE. Only the host
 * name (and an override that is a relay label, which names a host) is a host whose short form is
 * an alias; a plain override such as `build-box.staging` is a name only.
 */
export const ownNames = (settings: Settings, host = hostname()): SelfNames => {
  const override = settings.env["OMO_HARNESS_MACHINE"];
  const given = override === undefined || override === "" ? undefined : override;
  const names = [machineId(settings.env, host), deviceKey(host)];
  const hosts = [deviceKey(host)];
  if (given !== undefined && LABEL_HOST.test(given)) hosts.push(deviceKey(given));
  const printed = machineId(settings.env, host);
  return { names: given === undefined ? names : [...names, deviceKey(given)], hosts, printed };
};

export const rosterDrafts = (rows: readonly RosterRow[], here: Draft): Draft[] => {
  const hosts = new Map<string, RosterRow[]>();
  for (const row of rows) {
    const key =
      row.host === undefined ? `row:${deviceKey(row.name)}` : `host:${deviceKey(row.host)}`;
    hosts.set(key, [...(hosts.get(key) ?? []), row]);
  }
  return [...hosts].flatMap(([key, same]): Draft[] => {
    // Its names as machine ids and as written: a pointer keeps the reach's `builder[CLI]` as is.
    const written = same.flatMap((row) => [row.name, row.host ?? row.name]);
    const names = new Set([...written.map(deviceKey), ...written.map(plainOf)]);
    // A row naming this machine is this machine: its other names are this machine's too.
    if ([...names].some((name) => here.names.has(name))) {
      for (const name of names) here.names.add(name);
      return [];
    }
    const reached = same.find((row) => row.state === "connected") ?? same[0];
    const hostNames = same.flatMap((row) => (row.host === undefined ? [] : [deviceKey(row.host)]));
    const plain = new Set(same.flatMap((row) => [row.name, row.host ?? row.name]).map(plainOf));
    return [
      {
        kind: "device",
        key,
        ...(reached === undefined ? {} : { row: reached.name }),
        names,
        plain,
        hosts: new Set(hostNames),
        rows: [],
      },
    ];
  });
};

const join = (draft: Draft, id: string, rows: readonly RelayRow[]): void => {
  draft.rows.push(...rows);
  draft.names.add(id);
  for (const row of rows) draft.names.add(row.id.toLowerCase());
};

// This machine's own relay devices are this machine; a device the relay says is not this one
// never is, whatever its name.
/** A name as written, ignoring case and a `.local` suffix: `Build Box` is not `build-box`. */
export const plainOf = (name: string): string => name.toLowerCase().replace(/\.local$/, "");

export const joinRelay = (drafts: Draft[], here: Draft, relay: Relay): void => {
  for (const row of relay.rows.filter((each) => each.self)) join(here, deviceKey(row.name), [row]);
  // Relay devices are told apart by their own names, whole: `build-box` and `Build Box` are two,
  // `station` and `Station.local` one.
  const spellings = new Map<string, RelayRow[]>();
  for (const row of relay.rows.filter((each) => !each.self)) {
    const raw = plainOf(row.name);
    spellings.set(raw, [...(spellings.get(raw) ?? []), row]);
  }
  const others = drafts.filter((draft) => draft !== here);
  const loose: [string, RelayRow[]][] = [];
  for (const [raw, rows] of spellings) {
    const labelled = rows.some((row) => LABEL_HOST.test(row.name));
    // A plain name joins the roster machine it is written as; a label, the one its host names.
    const id = labelled ? deviceKey(raw) : plainOf(raw);
    const owners = others.filter(
      (draft) =>
        draft.row !== undefined && (labelled ? draft.names.has(id) : draft.plain?.has(id) === true),
    );
    const [owner] = owners;
    if (owners.length === 1 && owner !== undefined) join(owner, id, rows);
    else loose.push([id, rows]);
  }
  for (const [id, rows] of loose) {
    const labelled = rows.some((row) => LABEL_HOST.test(row.name));
    const owners = labelled
      ? others.filter(
          (draft) =>
            draft.rows.length === 0 &&
            [...draft.hosts].some((host) => shortOf(host) === shortOf(id)),
        )
      : [];
    const [owner] = owners;
    if (owners.length === 1 && owner !== undefined) {
      join(owner, id, rows);
      continue;
    }
    // A relay label (`<app> on <host>`) names a host; a plain relay name is only a name.
    const draft: Draft = {
      kind: "device",
      key: `relay:${rows.map((row) => row.id).join(",")}`,
      names: new Set(),
      hosts: new Set(labelled ? [id] : []),
      rows: [],
    };
    join(draft, id, rows);
    drafts.push(draft);
  }
};

export const ordered = (rows: readonly RelayRow[]): string[] =>
  [...rows.filter((row) => row.online), ...rows.filter((row) => !row.online)].map((row) => row.id);
