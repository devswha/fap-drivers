import type { Settings } from "../core/env.ts";
import { asText, isRecord, type Json } from "../core/files.ts";
import { Refusal, type ErrorBody } from "../core/result.ts";
import { linkTo } from "../link/link.ts";
import { keptRelay, learnRelay, recordOf } from "../link/record.ts";
import type { Machine } from "./machines.ts";
import { transportOf } from "./reach.ts";

// A host the reach reaches (with no roster to say what it is) under the exact name of a relay
// device is that device's machine unless the host says it is another one. Two relay devices of
// that name are refused before anything is asked. The host is asked once, over the link its calls
// ride (its own row of devices(), one frame on its pipe), and its answer is kept in the caller's
// link record of it (link/record.ts) for ten minutes, so no call in that time asks again. A host
// that names the device's id among its own, or names none (no relay there, or a far home), is that
// machine: the calls go by the reach. One that names only other ids is another machine, refused
// naming both, and only on an answer asked for now. A host the reach cannot resolve by that very
// name is no host of that name: the device is reached through the relay. Every other failure to
// ask (no answer, a deadline, a stop, a skill that cannot say) is the device being unavailable,
// never an ambiguity.

type Asked =
  | { readonly kind: "ids"; readonly ids: readonly string[] }
  | { readonly kind: "unreachable" };

const refused = (name: string, candidates: readonly string[], why: string): Refusal =>
  new Refusal("ambiguous_target", `"${name}" ${why}.`, {
    next_action: "Pass the device's relay id, as devices() lists it.",
    details: { reason: "device_ambiguous", candidates },
  });

const stopped = (host: string): Refusal =>
  new Refusal("device_unavailable", `Asking ${host} which relay device it is was stopped.`, {
    details: { device: host, reason: "aborted" },
  });

const cannotSay = (host: string, said: string): Refusal =>
  new Refusal("device_unavailable", `${host} did not say which relay device it is: ${said}`, {
    next_action:
      "Update the skill on that machine, or pass the device's relay id, as devices() lists it.",
    details: { device: host, reason: "identity_unknown" },
  });

/**
 * The machine `name` names once its host has said which relay device it is (see above). `now` is
 * the clock its kept answer is written and judged by; a test injects its own.
 */
export const confirmed = async (
  settings: Settings,
  name: string,
  machine: Machine,
  signal?: AbortSignal,
  now: () => number = Date.now,
): Promise<Machine> => {
  const host = machine.reach ?? name;
  const { unverified: _unverified, reach: _reach, ...relayOnly } = machine;
  const { unverified: _shown, ...shown } = machine;
  if (machine.relay.length > 1) {
    throw refused(name, [host, ...machine.relay], "names more than one relay device");
  }
  // Nothing shows a host that names none, or the device among its own, to be another machine.
  const isThat = (ids: readonly string[]): boolean =>
    ids.length === 0 || ids.some((id) => machine.relay.includes(id));
  const kept = keptRelay(await recordOf(settings.stateDir, host), now);
  if (kept !== undefined && isThat(kept)) return shown;
  const asked = await askHost(settings, host, signal, now);
  if (asked.kind === "unreachable") return relayOnly;
  if (isThat(asked.ids)) return shown;
  throw refused(
    name,
    [host, ...machine.relay],
    "is both a host the reach reaches and a relay device, and that host names other relay devices as its own",
  );
};

// What a host says of its own relay devices: its row of devices(), asked over the link its calls
// ride, kept for the calls that follow. A refusal of the link itself (the host was not reached or
// did not answer, or the route to it needs a newer skill) is what the call would have met, so it
// is answered as it is. A skill that answers no devices() at all (one from before it) cannot say
// which device it is.
const askHost = async (
  settings: Settings,
  host: string,
  signal: AbortSignal | undefined,
  now: () => number,
): Promise<Asked> => {
  if (signal?.aborted === true) throw stopped(host);
  const reply = await linkTo(settings, host).call(
    "devices",
    {},
    signal === undefined ? {} : { signal },
  );
  if (reply.kind === "error") {
    if (noSuchHost(settings, host, reply.error)) return { kind: "unreachable" };
    const { code, message, details } = reply.error;
    if (code === "unsupported" && details?.["op"] === "devices") throw cannotSay(host, message);
    if (code === "device_unavailable" || code === "unsupported")
      throw new Refusal(code, message, reply.error);
    throw cannotSay(host, message);
  }
  const ids = idsOf(reply);
  if (ids === undefined) throw cannotSay(host, "its devices() has no row of its own.");
  await learnRelay(settings, host, ids, now);
  return { kind: "ids", ids };
};

// No host of that name at all, as the reach itself says so (never anything the host printed): ssh
// that could not resolve that very name (a jump host it could not resolve says nothing of the
// target), hc that knows no such machine.
const noSuchHost = (settings: Settings, host: string, error: ErrorBody): boolean => {
  const output = asText(error.details?.["output"]);
  if (error.code !== "device_unavailable" || output === undefined) return false;
  if (error.details?.["answered_by"] === "device") return false;
  return transportOf(settings) === "ssh" ? missesOnly(output, host) : HC_NO_HOST.test(output);
};

const SSH_NO_HOST = /^ssh: Could not resolve hostname (\S+): (.*)$/gm;
// What a resolver says when a name has no address at all; a temporary failure says nothing of it.
const NO_SUCH_NAME =
  /Name or service not known|nodename nor servname provided|No address associated with hostname|Name does not resolve|Unknown host/i;

// ssh names the host it could not resolve, lowercased: every such line must name the target, and
// say the name has no address, not that it could not be looked up now.
const missesOnly = (stderr: string, host: string): boolean => {
  const missed = [...stderr.matchAll(SSH_NO_HOST)];
  return (
    missed.length > 0 &&
    missed.every(([, name, why]) => name === host.toLowerCase() && NO_SUCH_NAME.test(why ?? ""))
  );
};
const HC_NO_HOST = /^\{"error":\{.*"kind":"machine_unknown"|^hc: no machine named /m;

// The id the relay CLI gives the one row it lists in a home that is on no relay (its kind
// "local"): the machine itself, never a relay device.
const OFF_RELAY = "local";

// The ids of the relay devices a host's own row of devices() lists, or undefined when its answer
// has no such row (a skill that cannot say).
const idsOf = (answer: Json): readonly string[] | undefined => {
  const rows = answer["devices"];
  if (!Array.isArray(rows)) return undefined;
  const here: unknown = rows.find((row: unknown) => isRecord(row) && row["local"] === true);
  const relay = isRecord(here) ? here["relay"] : undefined;
  if (!Array.isArray(relay)) return undefined;
  return relay.flatMap((row: unknown) =>
    isRecord(row) && typeof row["id"] === "string" && row["id"] !== OFF_RELAY ? [row["id"]] : [],
  );
};
