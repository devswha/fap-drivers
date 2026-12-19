import { tmpdir } from "node:os";
import type { Env } from "./contract.ts";
import { childEnv } from "../core/env-secrets/env.ts";
import { asText, isRecord, type Json } from "../core/disk/files.ts";
import { Refusal } from "../core/primitives/result.ts";
import { accountDevices, type AccountDevice } from "../device/account-devices.ts";
import { deliveryUnknown, outcomeOfCode, type Op } from "../device/omo-outcome.ts";
import { scopedForOmo } from "../device/omo-hop.ts";
import { loadOmoSdk, loadThreadSdk, runtimeOf, type OmoPlace } from "../device/omo-runtime.ts";
import { extractPayload, refusalFromTool } from "../device/tools-answer.ts";
import type { ThreadTools } from "../device/tools-port.ts";

// How the omo driver reaches the account relay: omo's thread SDK and omo SDK, loaded in the
// runner's own process from the omo this machine runs. Every answer is the SDK's typed result,
// never a child's output or its stderr.

/** The names omo's SDKs never see, as for every omo child. */
export const SCRUB = ["PI_*", "SENPI_*", "OMO_*"] as const;

/** A refusal as omo's SDKs type one. */
export type Failure = {
  readonly code: string;
  readonly message: string;
  readonly next_action?: string;
  readonly details?: Json;
};

export type Answer =
  | { readonly kind: "ok"; readonly json: Json }
  | { readonly kind: "error"; readonly error: Failure };

export type Relay = {
  /** One thread call; a call whose transport failed throws, since nobody can say what it did. */
  readonly call: (
    op: keyof ThreadTools,
    args: Readonly<Record<string, unknown>>,
  ) => Promise<Answer>;
  /** The account's devices; throws the typed refusal that stopped the read. */
  readonly devices: () => Promise<AccountDevice[]>;
  /** The omo release the SDKs ship with, when they name one. */
  readonly version: string | undefined;
  readonly dispose: () => Promise<void>;
};

export const placeFor = (binary: string, env: Env, home: string): OmoPlace => ({
  env: childEnv(env, { scrub: SCRUB }),
  lookup: env,
  home,
  // A relay thread's cwd is a folder on its device; the SDKs run from one that exists here.
  cwd: tmpdir(),
  binary,
});

const failureOf = (payload: Json): Failure => {
  const error = isRecord(payload["error"]) ? payload["error"] : {};
  const code = asText(error["code"]) ?? "unknown";
  const next_action = asText(error["next_action"]);
  return {
    code,
    message: asText(error["message"]) ?? code,
    ...(next_action === undefined ? {} : { next_action }),
    ...(isRecord(error["details"]) ? { details: error["details"] } : {}),
  };
};

export const typedOf = (payload: Json | undefined): Answer =>
  payload?.["kind"] === "ok"
    ? { kind: "ok", json: payload }
    : { kind: "error", error: failureOf(payload ?? {}) };

/** The typed refusal of a failed step, as the caller sees it: the SDK's code, message and next action. */
export const refusalOf = (op: string, error: Failure): Refusal =>
  refusalFromTool(op, { kind: "error", error });

/** A call's answer, or a lost one (`transport_closed`) when the call threw: nobody can say what it did. */
export const answerOrLost = (call: Promise<Answer>): Promise<Answer> =>
  call.catch((error: unknown): Answer => {
    if (!(error instanceof Error)) throw error;
    return { kind: "error", error: { code: "transport_closed", message: error.message } };
  });

/**
 * A call that changes the session and did not answer ok: omo's refusal of it before it changed
 * anything stands; any other answer, or none, leaves it unknown whether the call ran.
 */
export const changeRefused = (answer: Answer, op: keyof ThreadTools, outcome: Op): Refusal => {
  if (answer.kind === "ok") {
    return deliveryUnknown(
      new Refusal("harness_unavailable", `omo's ${op} answer did not say what it did.`),
    );
  }
  const refusal = refusalOf(op, answer.error);
  // A thread SDK without the call refuses it before asking anyone (omo-runtime.ts missingCall);
  // so does an engine that does not set models.
  const { code, details } = answer.error;
  const missing = code === "unsupported" && String(details?.["reason"]).endsWith(" call");
  return missing ||
    (outcome === "set_model" && code === "unsupported") ||
    outcomeOfCode(outcome, code) === "not_delivered"
    ? refusal
    : deliveryUnknown(refusal);
};

const NO_SDK = new Refusal(
  "harness_unavailable",
  "The omo on this machine has no thread SDK; the omo harness drives the relay through it.",
  { next_action: "Update omo to 5.1.83 or later (omo update), then retry." },
);

export const openRelay = async (place: OmoPlace): Promise<Relay> => {
  const runtime = await runtimeOf(place);
  const threads = runtime === undefined ? undefined : await loadThreadSdk(place, runtime);
  if (threads === undefined || runtime === undefined) throw NO_SDK;
  const omo = await loadOmoSdk(place, runtime);
  return {
    call: async (op, args) => {
      // A session is always named on its device, never by a bare id (device/omo-hop.ts).
      scopedForOmo(args);
      return typedOf(extractPayload((await threads.port[op]?.(args)) ?? {}));
    },
    devices: async () => {
      if (omo === undefined) throw NO_SDK;
      return accountDevices(omo, threads.port);
    },
    version: omo?.version,
    dispose: async () => {
      omo?.close();
      await threads.dispose();
    },
  };
};
