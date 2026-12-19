import type { Settings } from "../core/env-secrets/env.ts";
import { Refusal } from "../core/primitives/result.ts";
import { LOCAL } from "./reach.ts";
import { ordered } from "./machine-drafts.ts";
import { relayRoster } from "./relay-roster.ts";
import { ambiguous, type Machine } from "./machines.ts";

const unresolved = (machine: Machine, why: string): Refusal =>
  new Refusal("device_unavailable", `The account relay ${why}.`, {
    details: {
      device: machine.kind === "here" ? LOCAL : machine.name,
      reason: "device_unresolved",
    },
  });

/**
 * The address the account relay takes for `thread` on `machine`: `<its relay device id>/<thread>`,
 * else (the relay's list unread) `<its whole name>/<thread>`, which the relay resolves; a machine
 * the list shows no device of is refused. This machine's own device is read here when needed.
 */
export const relayAddressOf = async (
  settings: Settings,
  machine: Machine,
  thread: string,
): Promise<string> => {
  if (machine.kind === "here" && !machine.relayRead) {
    const relay = await relayRoster(settings);
    if (typeof relay === "string") throw unresolved(machine, `devices could not be read: ${relay}`);
    const device = ordered(relay.rows.filter((row) => row.self))[0];
    if (device === undefined) throw unresolved(machine, "lists no device for this machine");
    return `${device}/${thread}`;
  }
  return `${relayTarget(machine)}/${thread}`;
};

/** The relay device a machine already resolved is reached on, or its whole name (list unread). */
export const relayTarget = (machine: Machine): string => {
  if (!machine.relayRead && machine.kind === "device") return machine.name;
  const [device, ...more] = machine.relay;
  if (device === undefined)
    throw unresolved(
      machine,
      `lists no device of ${machine.kind === "here" ? LOCAL : machine.name}`,
    );
  // Two relay devices of one name are not told apart by guessing: name one by its id.
  if (more.length > 0)
    throw ambiguous(
      machine.kind === "here" ? LOCAL : machine.name,
      machine.relay,
      "has more than one relay device",
    );
  return device;
};

export const reachOf = (machine: Machine): string => {
  if (machine.kind === "here") return LOCAL;
  if (machine.reach !== undefined) return machine.reach;
  throw new Refusal(
    machine.relay.length === 0 ? "invalid_arguments" : "device_unavailable",
    `No reach target for ${machine.name}.`,
    { details: { reason: "relay_only", device: machine.name } },
  );
};
