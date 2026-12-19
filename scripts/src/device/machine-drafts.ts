import { hostname } from "node:os";
import type { Settings } from "../core/env-secrets/env.ts";
import { cutKey, deviceKey, LABEL_HOST, machineId } from "../core/thread-store/origin.ts";
import type { Relay, RelayDevice } from "./relay-roster.ts";
import type { RosterRow } from "./roster.ts";
import { hostSetting } from "../core/primitives/host-names.ts";

// The machines a name is resolved among (device/machines.ts), drafted from this machine's names,
// the reach roster and the account relay's devices.

export type RelayRow = RelayDevice & { readonly self: boolean };

/** This machine's machine ids, and those of them that are host names (whose aliases count). */
export type SelfNames = {
  readonly names: readonly string[];
  readonly hosts: readonly string[];
  /** The machine id this machine prints in its node ids; written so, it names this machine. */
  readonly printed?: string;
  /**
   * The ids a skill from before sisyphuslabs/omo-harness-skill#87 cut its long names to (core/thread-store/origin.ts `cutKey`); none for a
   * machine whose names all fit an address.
   */
  readonly cuts?: readonly string[];
};

export type Draft = {
  readonly kind: "here" | "device";
  readonly key: string;
  readonly row?: string;
  readonly names: Set<string>;
  /** Its roster names and hosts as written (ignoring case and `.local`): a relay name joins by these. */
  readonly plain?: ReadonlySet<string>;
  readonly hosts: Set<string>;
  /** Hosts its roster rows carry with other rows: such a host names none of them alone. */
  readonly shared?: ReadonlySet<string>;
  readonly rows: RelayRow[];
  /** The ids a skill from before sisyphuslabs/omo-harness-skill#87 cut its long names to: each still names it, after its names. */
  readonly cuts?: Set<string>;
};

// The ids a skill from before sisyphuslabs/omo-harness-skill#87 gave those of `names` too long for an address (`cutKey`).
const cutsOf = (names: readonly string[]): string[] =>
  names.flatMap((name) => (cutKey(name) === deviceKey(name) ? [] : [cutKey(name)]));

const shortOf = (id: string): string => id.split(".")[0] ?? id;

export const shortsOf = (hosts: Iterable<string>): Set<string> =>
  new Set([...hosts].filter((host) => host.includes(".")).map(shortOf));

/**
 * This machine's names: its id in node ids, its host name, its FAP_DRIVERS_MACHINE. Only the host
 * name (and an override that is a relay label, which names a host) is a host whose short form is
 * an alias; a plain override such as `build-box.staging` is a name only.
 */
export const ownNames = (settings: Settings, host = hostname()): SelfNames => {
  const override = hostSetting(settings.env, "FAP_DRIVERS_MACHINE");
  const given = override === undefined || override === "" ? undefined : override;
  const names = [machineId(settings.env, host), deviceKey(host)];
  const hosts = [deviceKey(host)];
  if (given !== undefined && LABEL_HOST.test(given)) hosts.push(deviceKey(given));
  const printed = machineId(settings.env, host);
  const written = given === undefined ? [host] : [host, given];
  return {
    names: given === undefined ? names : [...names, deviceKey(given)],
    hosts,
    printed,
    cuts: cutsOf(written),
  };
};

/**
 * How each roster row is written: its name, which is the machine, and its host, an alias spelling
 * only while no other row carries it (machines made from one template often share a host name).
 */
export const rosterSpellings = (
  rows: readonly RosterRow[],
): ((row: RosterRow) => {
  readonly written: string[];
  readonly host?: string;
  readonly shared?: string;
}) => {
  const carried = new Map<string, number>();
  for (const { host } of rows)
    if (host !== undefined) carried.set(deviceKey(host), (carried.get(deviceKey(host)) ?? 0) + 1);
  return ({ name, host }) =>
    host !== undefined && carried.get(deviceKey(host)) === 1
      ? { written: [name, host], host }
      : { written: [name], ...(host === undefined ? {} : { shared: host }) };
};

export const rosterDrafts = (rows: readonly RosterRow[], here: Draft): Draft[] => {
  const spelled = rosterSpellings(rows);
  const machines = new Map<string, RosterRow[]>();
  for (const row of rows) {
    const key = `row:${deviceKey(row.name)}`;
    machines.set(key, [...(machines.get(key) ?? []), row]);
  }
  return [...machines].flatMap(([key, same]): Draft[] => {
    // Its names as machine ids and as written: a pointer keeps the reach's `builder[CLI]` as is.
    const written = same.flatMap((row) => spelled(row).written);
    const names = new Set([...written.map(deviceKey), ...written.map(plainOf)]);
    const cuts = cutsOf(written);
    // A row naming this machine is this machine: its other names are this machine's too.
    if ([...names].some((name) => here.names.has(name))) {
      for (const name of names) here.names.add(name);
      for (const cut of cuts) here.cuts?.add(cut);
      return [];
    }
    const reached = same.find((row) => row.state === "connected") ?? same[0];
    const hostNames = same.flatMap((row) => {
      const { host } = spelled(row);
      return host === undefined ? [] : [deviceKey(host)];
    });
    const plain = new Set(written.map(plainOf));
    const shared = same.flatMap((row) => {
      const { shared: host } = spelled(row);
      return host === undefined ? [] : [deviceKey(host)];
    });
    return [
      {
        kind: "device",
        key,
        ...(reached === undefined ? {} : { row: reached.name }),
        names,
        plain,
        hosts: new Set(hostNames),
        ...(shared.length === 0 ? {} : { shared: new Set(shared) }),
        rows: [],
        cuts: new Set(cuts),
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
