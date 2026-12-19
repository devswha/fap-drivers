import type { Settings } from "../core/env-secrets/env.ts";
import { retireLinks } from "./select.ts";

// What a client's close() ends: the calls and subscriptions that client started, on every route,
// which stop on its signal (local.ts, selected.ts), and nothing of another client of its caller.
// The pipes a caller's clients share are retired, not cut: they take no new request and end once
// nothing rides them, so another client's subscription and call under way go on. The client stays
// usable: what it starts after close() runs under a fresh signal and chooses its route again.

export type ClientScope = {
  /** The signal what the client starts now stops on. */
  readonly signal: () => AbortSignal;
  /** Fires the signal of everything started so far; what comes next gets a fresh one. */
  readonly close: () => void;
};

export const clientScope = (): ClientScope => {
  let current = new AbortController();
  return {
    signal: () => current.signal,
    close: () => {
      const ending = current;
      current = new AbortController();
      ending.abort();
    },
  };
};

/** `value` with its client's signal added to its own, when it has a client. */
export const scoped = <T extends { readonly signal?: AbortSignal }>(
  settings: Settings,
  value: T,
): T => {
  const client = settings.client?.signal();
  if (client === undefined) return value;
  const { signal } = value;
  return { ...value, signal: signal === undefined ? client : AbortSignal.any([client, signal]) };
};

/** A client's close(): stops what it started, then lets its caller's route choices go. */
export const closeClient = async (settings: Settings): Promise<void> => {
  settings.client?.close();
  await retireLinks(settings);
};
