export const ERROR_CODES = [
  "invalid_arguments",
  "not_found",
  "ambiguous_target",
  "scope_denied",
  "alias_taken",
  "name_conflict",
  "model_not_found",
  "model_ambiguous",
  "thinking_level_unsupported",
  "message_too_large",
  "cursor_stale",
  "idempotency_conflict",
  "unsupported",
  "closed",
  "harness_unavailable",
  "device_unavailable",
  "expected_turn_mismatch",
  "driver_changed",
  "writes_held",
  "already_answered",
  "approval_unavailable",
] as const;
export type ErrorCode = (typeof ERROR_CODES)[number];

type Extra = {
  readonly next_action?: string;
  readonly details?: Readonly<Record<string, unknown>>;
};

export type ErrorBody = { readonly code: ErrorCode; readonly message: string } & Extra;
export type Failure = { readonly kind: "error"; readonly error: ErrorBody };
export type Ok<T> = { readonly kind: "ok"; readonly warning?: string } & T;
export type Result<T> = Ok<T> | Failure;

export class Refusal extends Error {
  readonly body: ErrorBody;

  constructor(code: ErrorCode, message: string, extra: Extra = {}) {
    super(message);
    this.name = "Refusal";
    this.body = { code, message, ...extra };
  }
}

export type Effect<T> = { readonly value: T } | { readonly error: ErrorBody };
type KeyRecord<T> = { readonly first?: T; readonly possible?: NonNullable<ErrorBody["details"]> };

/** Receiver advice is safe only if this call and its earlier attempts made no possible effect. */
export const recoveryAction = (
  action: string | undefined,
  details?: ErrorBody["details"],
): string | undefined => {
  const reason = details?.["reason"];
  if (details?.["partial"] === true && typeof details["copy"] === "string")
    return `Recover the confirmed harness copy "${details["copy"]}" before using it. Do not fork again.`;
  if (reason === "fork_indeterminate" || details?.["cause"] === "fork_indeterminate")
    return "A missing thread in thread_list cannot confirm whether the copy exists. Do not fork again.";
  if (reason !== "delivery_unknown" && details?.["prior_effect"] !== true) return action;
  const key = details?.["idempotency_key"];
  if (details?.["operation"] !== "thread_create" || typeof key !== "string")
    return "Read the thread to confirm what happened before calling again.";
  if (typeof details["stored"] === "string" && details["stored"] === details["thread"]) {
    const address =
      typeof details["device"] === "string"
        ? `${details["device"]}/${details["stored"]}`
        : details["stored"];
    return `Read the existing thread ${address} to check its first turn before sending anything.`;
  }
  const install =
    typeof details["output"] === "string" &&
    typeof details["device"] === "string" &&
    details["answered_by"] !== "device"
      ? ` If the device lacks the skill, use device(${JSON.stringify(details["device"])}).install() before reading it.`
      : "";
  return `Check thread_list on the original device and recover the receipt for idempotency_key ${JSON.stringify(key)}. If the thread is listed, read it by its whole ID. Its absence does not prove the create failed.${install}`;
};

const withWarning = <T extends object>(
  value: T,
  warning?: string,
): T & { readonly warning?: string } => (warning === undefined ? value : { ...value, warning });

/** A used key resolves to its original receipt; a failed cache write is never receiver evidence. */
export function receiptFrom<T extends object>(
  effect: Effect<T> | undefined,
  warning: string | undefined,
  key: { readonly first: T },
): Ok<T>;
export function receiptFrom<T extends object>(
  effect: { readonly value: T },
  warning?: string,
): Ok<T>;
export function receiptFrom(effect: { readonly error: ErrorBody }, warning?: string): Failure;
export function receiptFrom(
  effect: { readonly error: ErrorBody },
  warning: string | undefined,
  key: { readonly possible: NonNullable<ErrorBody["details"]> },
): Failure;
export function receiptFrom<T extends object>(
  effect: Effect<T>,
  warning: string | undefined,
  key: KeyRecord<T>,
): Result<T>;
export function receiptFrom<T extends object>(
  receiver: Effect<T> | undefined,
  warning?: string,
  keyRecord?: KeyRecord<T>,
): Result<T> {
  const effect = keyRecord?.first === undefined ? receiver : { value: keyRecord.first };
  if (effect === undefined) throw new TypeError("a receipt needs receiver or key evidence");
  if ("value" in effect) {
    return withWarning({ kind: "ok" as const, ...effect.value }, warning);
  }
  const error: ErrorBody = keyRecord?.possible
    ? {
        ...effect.error,
        code: "device_unavailable",
        message:
          effect.error.details?.["reason"] === "delivery_unknown"
            ? effect.error.message
            : `${effect.error.message} The call may have run there; it was not made again.`,
        details: {
          ...effect.error.details,
          ...(effect.error.details?.["reason"] === "fork_indeterminate" && {
            cause: "fork_indeterminate",
          }),
          refusal: effect.error.code,
          ...keyRecord.possible,
          prior_effect: true,
          reason: "delivery_unknown",
        },
      }
    : effect.error;
  const { details } = error;
  const advice = recoveryAction(error.next_action, details);
  return {
    kind: "error",
    error: {
      ...error,
      ...(advice && { next_action: advice }),
      ...(warning && { details: { ...details, warning } }),
    },
  };
}

/** Only wrap writes *after* a receiver answer (never admission, dispatch or validation). */
export const persistenceWarning = async (
  write: () => Promise<unknown>,
): Promise<string | undefined> => {
  try {
    await write();
    return undefined;
  } catch (error) {
    return `Local receipt cache was not updated: ${String(error)}`;
  }
};

export const cached = async <T extends object>(
  value: T,
  write: () => Promise<void>,
): Promise<T & { readonly warning?: string }> => {
  return withWarning(value, await persistenceWarning(write));
};

export const cachedRefusal = async (
  refusal: Refusal,
  write: () => Promise<void>,
): Promise<Refusal> => {
  const decided = receiptFrom({ error: refusal.body });
  const { error } = receiptFrom(decided, await persistenceWarning(write));
  return new Refusal(error.code, error.message, error);
};

/** A held admission lock is released on every exit, but its release is not a second verdict. */
export const finalizeReceipt = async <T extends object>(
  run: () => Promise<T>,
  release: () => Promise<void>,
) => {
  let value: T;
  try {
    value = await run();
  } catch (error) {
    if (error instanceof Refusal) throw await cachedRefusal(error, release);
    await release();
    throw error;
  }
  return cached(value, release);
};

export const settle = async <T extends object>(run: () => Promise<T>): Promise<Result<T>> => {
  try {
    return receiptFrom({ value: await run() });
  } catch (error) {
    if (error instanceof Refusal) return receiptFrom({ error: error.body });
    throw error;
  }
};

export const assertNever = (value: never): never => {
  throw new TypeError(`unexpected variant: ${JSON.stringify(value)}`);
};
