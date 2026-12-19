import type { Settings } from "../core/env.ts";
import { asText, isRecord, type Json } from "../core/files.ts";
import { Refusal, type Result } from "../core/result.ts";
import { runOn, transportOf } from "../device/reach.ts";
import { CALL_TIMEOUT_S, REMOTE_CALL, TOOL_PATH, type CallLimits } from "./exec.ts";
import type { Hello } from "./link.ts";
import { linkFailure } from "./outcome.ts";
import type { Clock } from "./pipe.ts";
import { fresh, learn, learnRevision, recordOf, unsupportedOp, type LinkRecord } from "./record.ts";

// The caller's record gate (link/record.ts). A call on a device is sent only once what the
// caller learned about it agrees: a stale record costs one hello before the call, a fresh one
// none, and an op the host's last handshake did not list is refused before anything is sent.

/**
 * The clock a record's freshness is judged by, and route selection waits by (link/select.ts); a
 * test injects its own, either half or both.
 */
export type ExecClock = { readonly clock?: Partial<Clock> };

/** One more call to the same device, on the route the call being answered took. */
type Ask = (op: string) => Promise<Result<Json>>;

/** The hello a host answered, or undefined when the answer is not one this caller speaks. */
export const helloOf = (body: Json): Hello | undefined => {
  const ops: unknown = body["ops"];
  if (
    body["link"] !== 1 ||
    body["access"] !== "full" ||
    body["preset_ceiling"] !== "full-access" ||
    !Array.isArray(ops) ||
    !ops.every((op: unknown): op is string => typeof op === "string")
  )
    return undefined;
  const skill_head = asText(body["skill_head"]);
  const host_id = asText(body["host_id"]);
  return {
    link: 1,
    access: "full",
    preset_ceiling: "full-access",
    ops,
    ...(skill_head === undefined ? {} : { skill_head }),
    ...(host_id === undefined ? {} : { host_id }),
  };
};

/** The gate of one device: `gate` before a call, `handshake` as the probe, `dispatched` after. */
export const gateOf = (settings: Settings, device: string, clock: () => number) => {
  // A hello that brought no answer back (the reach failed, or what came back is not a JSON
  // object) ends the call here: nothing else is sent and nothing is learned, so the refusal says
  // the call was never delivered (omo-outcome.ts), as the pipe route's failed hello does, and the
  // next call asks again.
  const failed = (output: string): Refusal =>
    linkFailure(device, "not_reached", "hello_failed", output, "exec");
  // The handshake is beneath the call layer: it carries no op envelope and crosses no op-level
  // fault, so it asks the far's CLI directly rather than through callOn.
  const probe = async (limits: CallLimits): Promise<Json> => {
    const via = transportOf(settings) === "hc" ? "export OMO_HARNESS_VIA=hc; " : "";
    const output = await runOn(settings, {
      device,
      script: `${TOOL_PATH}; ${via}${REMOTE_CALL}`,
      args: ["hello"],
      stdin: "{}",
      timeout_s: limits.timeout_s ?? CALL_TIMEOUT_S,
      ...(limits.signal === undefined ? {} : { signal: limits.signal }),
    });
    if (output.exit_code !== 0) throw failed(`${output.stdout}${output.stderr}`);
    let parsed: unknown;
    try {
      parsed = JSON.parse(output.stdout);
    } catch (error) {
      if (error instanceof SyntaxError) throw failed(output.stdout);
      throw error;
    }
    if (!isRecord(parsed)) throw failed(output.stdout);
    return parsed;
  };
  const handshake = async (limits: CallLimits): Promise<Hello | { readonly legacy: true }> => {
    const body = await probe(limits);
    // An answer confirms the machine, and the record keeps the per-call route as the one chosen.
    const rode = { kind: "exec", via: transportOf(settings) } as const;
    const hello = body["kind"] === "ok" ? helloOf(body) : undefined;
    if (hello !== undefined) {
      // Refuses here, leaving the record untouched, when the host behind the name changed.
      await learn(settings, device, hello, clock, rode);
      return hello;
    }
    // Any other answer is a skill from before the handshake speaking today's plain protocol:
    // its calls are sent and its own answers speak, and no op list is recorded for it.
    await learn(settings, device, { legacy: true }, clock, rode);
    return { legacy: true };
  };
  const refuses = (op: string, record: LinkRecord | undefined): Result<Json> | undefined =>
    record?.ops !== undefined && record.legacy !== true && !record.ops.includes(op)
      ? { kind: "error", error: unsupportedOp(device, op, record.skill_head).body }
      : undefined;
  // A host that never learned the handshake has no op list to check, so its calls are sent and
  // its own answers speak; a fresh one is trusted for ten minutes, then asked again.
  const gate = async (op: string, limits: CallLimits): Promise<Result<Json> | undefined> => {
    let record = await recordOf(settings.stateDir, device);
    if (fresh(record, clock)) return refuses(op, record);
    try {
      await handshake(limits);
      record = await recordOf(settings.stateDir, device);
    } catch (error) {
      if (!(error instanceof Refusal)) throw error;
      return { kind: "error", error: error.body };
    }
    return refuses(op, record);
  };
  // A host too old for the handshake answers a call it cannot dispatch with its usage refusal;
  // the caller reads that as the `unsupported` a known op list would have refused with earlier.
  // Such a host reported no revision in a hello, so the refusal names the one its fleet_local
  // reports, which skills from before the handshake answer, kept in the record until its next
  // handshake so the next op it lacks asks no more; one that lacks fleet_local itself has just
  // said so, and is not asked again.
  const dispatched = async (op: string, reply: Result<Json>, ask: Ask): Promise<Result<Json>> => {
    if (reply.kind !== "error") return reply;
    const { code, message } = reply.error;
    if (code !== "invalid_arguments" || message !== `Unknown call "${op}".`) return reply;
    const known = (await recordOf(settings.stateDir, device))?.skill_head;
    const asking = known === undefined && op !== "fleet_local";
    const local = asking ? await ask("fleet_local") : undefined;
    const learned = local?.kind === "ok" ? asText(local["skill_head"]) : undefined;
    if (learned !== undefined) await learnRevision(settings, device, learned);
    return { kind: "error", error: unsupportedOp(device, op, known ?? learned).body };
  };
  return { gate, handshake, dispatched };
};
