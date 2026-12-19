import type { Watching } from "../../src/core/disk/tail.ts";

// A watch whose only change notices are the ones its test delivers, after the change it stands
// for, and whose rescan never comes. A platform watch gives no notice of when it is armed (macOS
// arms its event streams on another thread, and rebuilds every stream of the process whenever a
// watch is added or closed), so a test that waits on one can lose its only wake-up; this one is
// armed when it is made.
export const noticedWatching = () => {
  const listeners = new Set<() => void>();
  const watching: Watching = {
    now: () => Date.now(),
    after: (_ms, signal) =>
      new Promise<void>((resolve) => {
        if (signal?.aborted === true) resolve();
        else signal?.addEventListener("abort", () => resolve(), { once: true });
      }),
    watch: (_path, onChange) => {
      listeners.add(onChange);
      return { close: () => listeners.delete(onChange) };
    },
  };
  const notice = (): void => {
    for (const listener of listeners) listener();
  };
  return { watching, notice };
};
