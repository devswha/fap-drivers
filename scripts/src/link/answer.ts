import { option } from "../core/primitives/args.ts";
import type { Created } from "../core/create/create.ts";
import { resolveSettings } from "../core/env-secrets/env.ts";
import { Refusal, settle } from "../core/primitives/result.ts";
import { requireWholeId } from "../core/thread-store/target.ts";
import { clientOf } from "../connect.ts";
import type { DeviceCalls } from "../device/client.ts";
import { forwardedCreate, unwrap } from "../device/forwarded.ts";
import { addressedOp, PROTOCOL, outdatedSkill } from "../device/protocol.ts";
import { LOCAL } from "../device/reach.ts";
import { ENV_CARRIED } from "../device/remote.ts";
import type { DeviceThread } from "../device/create-on-device.ts";
import { unknownCall } from "../ops/index.ts";

type Calls = DeviceCalls<Created | DeviceThread>;

/**
 * Whether a call arrived the way another machine sends one, its JSON on stdin and stdin closed:
 * the route's `call <op> --device local` (every skill version), `--envelope`, `forward` and
 * `call-forwarded`. Any other call reads stdin only when asked to with `-` (code-yeongyu/fap-drivers#4).
 */
export const sentOnStdin = (flags: readonly string[], through: Received): boolean =>
  through !== "call" || flags.includes("--envelope") || option(flags, "--device") === LOCAL;

/**
 * The command a call arrived through: `call` (a script, or a skill that forwards with
 * `--device local`), `call-forwarded` (a machine that carries its caller's env facts) or
 * `forward` (protocol 5, which names the thread by its selector).
 */
export type Received = "call" | "call-forwarded" | "forward";

// Without the flag the calls are the top-level ones. A flag with no name after it must not fall
// back to them without saying so.
// A call forwarded from another machine says whether its caller was given an env, and carries
// what that caller handed over; the client here answers as that caller's would.
const callsOf = (
  args: readonly string[],
  env_given?: boolean,
  handed?: Record<string, string>,
  handedSecrets?: Record<string, string>,
  received?: "exact" | "bare",
): Calls => {
  const client =
    env_given === undefined &&
    handed === undefined &&
    handedSecrets === undefined &&
    received === undefined
      ? clientOf(resolveSettings())
      : clientOf({
          ...resolveSettings({
            ...(handed === undefined ? {} : { handed_env: handed }),
            ...(handedSecrets === undefined ? {} : { handed_secrets: handedSecrets }),
          }),
          ...(received === undefined ? {} : { received }),
          ...(env_given === undefined ? {} : { env_given }),
        });
  const name = option(args, "--device");
  if (name !== undefined) return client.device(name);
  if (!args.includes("--device")) return client;
  throw new Refusal("invalid_arguments", "--device needs a machine name.");
};

/**
 * What this machine answers one call: `op` with `input`, the JSON its caller wrote on stdin, and
 * `flags`, the words after the op. The answer is the JSON to print: the call's result, or the
 * refusal of the call itself.
 */
export const answerCall = async (
  op: string,
  input: unknown,
  flags: readonly string[],
  through: Received = "call",
): Promise<object> => {
  const forwarded = through !== "call";
  const versioned = through === "forward";
  const args = forwarded ? ["--device", LOCAL, ...flags] : flags;
  const { json: received, env, secrets } = unwrap(input, args);
  // Taken out only where it is carried and well formed; anywhere else it stays, and the call's
  // parser refuses it as unknown.
  const carried = ENV_CARRIED.includes(op) && typeof received["env_given"] === "boolean";
  const { env_given, ...rest } = received;
  const json = carried ? rest : received;
  // A forwarded call without the fact, or the plain `call <op> --device local` an older skill
  // forwards, comes from a caller this skill no longer speaks with: reading the missing fact as
  // false could let a client given env reach a shared server.
  const legacy = !forwarded && option(args, "--device") === LOCAL;
  const outdated = ENV_CARRIED.includes(op) && (forwarded ? !carried : legacy);
  // The fleet spans every machine, so it is a top-level call and never runs on one device.
  const result = await settle(async () => {
    const selector = option(args, "--selector");
    if (versioned && option(args, "--protocol") !== PROTOCOL) throw outdatedSkill(LOCAL);
    // Every caller that speaks this protocol names the selector, so its absence is a malformed
    // call, never a version gap.
    if (versioned && selector !== "bare" && selector !== "exact") {
      throw new Refusal(
        "invalid_arguments",
        `A forwarded ${op} must name its selector: "exact" or "bare".`,
        {
          details: { reason: "missing_field", field: "selector" },
        },
      );
    }
    const mode = versioned && selector === "bare" ? "bare" : "exact";
    if (outdated) {
      throw new Refusal(
        "invalid_arguments",
        `A forwarded ${op} must say whether its caller was given env.`,
        {
          next_action: "Install the current skill on the calling machine: device(name).install().",
          details: { reason: "caller_outdated" },
        },
      );
    }
    if (op === "fleet") return { result: await clientOf(resolveSettings()).call(op, json) };
    if (op === "thread_receipt" && !forwarded) return { result: unknownCall(op) };
    const receiving = (forwarded || legacy) && addressedOp(op);
    const suffix = json["thread"];
    const argsHere =
      receiving && mode === "exact" && typeof suffix === "string"
        ? {
            ...json,
            thread: requireWholeId(suffix.startsWith("local/") ? suffix.slice(6) : suffix),
          }
        : json;
    const client = callsOf(
      args,
      carried ? env_given === true : undefined,
      op === "thread_receipt" ? undefined : env,
      op === "thread_receipt" ? undefined : secrets,
      receiving || op === "thread_receipt" ? mode : undefined,
    );
    const answer = await client.call(op, argsHere);
    return {
      result: forwarded && op === "thread_create" ? await forwardedCreate(json, answer) : answer,
    };
  });
  return result.kind === "ok" ? result.result : result;
};
