import type { Settings } from "../core/env.ts";
import { isRecord } from "../core/files.ts";
import { Refusal } from "../core/result.ts";
import { checkReachName } from "../core/target.ts";
import type { Machine } from "./machines.ts";
import { runOn, transportOf } from "./reach.ts";
import { REMOTE_CLI, TOOL_PATH } from "./remote.ts";

// A host the reach reaches (with no roster to say what it is) under the exact name of a relay
// device is that device only when the host itself says so. Two relay devices of that name are
// refused before anything is asked. A host that reports the device's id as its own is that
// device: the call goes by the reach. One that reports another, or answers nothing it can read
// (an older skill, no relay there), is refused, naming both. A host the reach cannot connect to
// at all is no host of that name: the device is reached through the relay. Shown per call.

type Probe =
  | { readonly kind: "ids"; readonly ids: readonly string[] }
  | { readonly kind: "silent" }
  | { readonly kind: "unreachable" };

const refused = (name: string, candidates: readonly string[], why: string): Refusal =>
  new Refusal("ambiguous_target", `"${name}" ${why}.`, {
    next_action: "Pass the device's relay id, as devices() lists it.",
    details: { reason: "device_ambiguous", candidates },
  });

/** The machine `name` names once its host has said which relay device it is (see above). */
export const confirmed = async (
  settings: Settings,
  name: string,
  machine: Machine,
  signal?: AbortSignal,
): Promise<Machine> => {
  const host = machine.reach ?? name;
  const { unverified: _unverified, reach: _reach, ...relayOnly } = machine;
  if (machine.relay.length > 1) {
    throw refused(name, [host, ...machine.relay], "names more than one relay device");
  }
  const probe = await probeRelayIds(settings, host, signal);
  if (probe.kind === "unreachable") return relayOnly;
  if (probe.kind === "ids" && probe.ids.some((id) => machine.relay.includes(id))) {
    const { unverified: _shown, ...shown } = machine;
    return shown;
  }
  throw refused(
    name,
    [host, ...machine.relay],
    "is both a host the reach reaches and a relay device, not shown to be one machine",
  );
};

// What a host says of its own relay devices (cli.ts `call devices`, its own row of devices()).
const probeRelayIds = async (
  settings: Settings,
  host: string,
  signal: AbortSignal | undefined,
): Promise<Probe> => {
  let output;
  try {
    output = await runOn(settings, {
      device: checkReachName(host),
      script: `${TOOL_PATH}; exec bun ${REMOTE_CLI} call devices --device local`,
      stdin: "{}",
      timeout_s: 30,
      ...(signal === undefined ? {} : { signal }),
    });
  } catch (error) {
    // No reach on this machine at all (hc and ssh both missing): no host is reached by name.
    if (error instanceof Refusal) return { kind: "silent" };
    throw error;
  }
  // No host of that name at all, as the reach itself says so (not anything the host printed):
  // ssh that could not resolve that very name (255; a jump host it could not resolve says nothing
  // of the target), hc that knows no such machine.
  const transport = transportOf(settings);
  const sshMissed =
    transport === "ssh" && output.exit_code === 255 && missesOnly(output.stderr, host);
  if (
    !signal?.aborted &&
    (sshMissed || (transport === "hc" && output.exit_code !== 0 && HC_NO_HOST.test(output.stderr)))
  ) {
    return { kind: "unreachable" };
  }
  return output.exit_code === 0 ? idsOf(output.stdout) : { kind: "silent" };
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

// A host that ran the command but gave no answer of this skill (no skill there), or one that
// names no id (an older skill, no relay there), is a machine of that name that cannot say.
const idsOf = (stdout: string): Probe => {
  let answer: unknown;
  try {
    answer = JSON.parse(stdout);
  } catch {
    return { kind: "silent" };
  }
  if (!isRecord(answer) || typeof answer["kind"] !== "string") return { kind: "silent" };
  if (answer["kind"] !== "ok" || !Array.isArray(answer["devices"])) return { kind: "silent" };
  const here = answer["devices"].find((row: unknown) => isRecord(row) && row["local"] === true);
  const relay = isRecord(here) && Array.isArray(here["relay"]) ? here["relay"] : [];
  const ids = relay.flatMap((row: unknown) =>
    isRecord(row) && typeof row["id"] === "string" ? [row["id"]] : [],
  );
  return { kind: "ids", ids };
};
