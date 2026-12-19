import type { SessionRef } from "./contract.ts";

/** How a child's open ended: the ref it named, the error it threw, or an interrupt first. */
export type Opened =
  | { readonly kind: "opened"; readonly ref: SessionRef | undefined }
  | { readonly kind: "failed"; readonly error: unknown }
  | { readonly kind: "interrupted" };

// An interrupt overtakes an open the agent never answers: the caller withdraws what the open
// still waits on and discards the child, so the turn ends interrupted instead of waiting forever.
export const openUnlessInterrupted = async (
  opening: Promise<SessionRef | undefined> | undefined,
  interrupted: AbortSignal,
): Promise<Opened> => {
  const settled = Promise.resolve(opening).then(
    (ref): Opened => ({ kind: "opened", ref }),
    (error: unknown): Opened => ({ kind: "failed", error }),
  );
  return (await untilInterrupted(settled, interrupted)) ?? { kind: "interrupted" };
};

// Readiness, session opening and admission can all wait for a silent harness.
export const untilInterrupted = async <T>(
  pending: Promise<T>,
  signal: AbortSignal,
): Promise<T | undefined> => {
  const cut = Promise.withResolvers<undefined>();
  const stop = (): void => cut.resolve(undefined);
  if (signal.aborted) stop();
  else signal.addEventListener("abort", stop, { once: true });
  try {
    return await Promise.race([pending, cut.promise]);
  } finally {
    signal.removeEventListener("abort", stop);
  }
};
