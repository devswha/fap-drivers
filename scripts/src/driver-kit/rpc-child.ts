import { signalGroup } from "../core/process/group-ending.ts";
import { hasCode } from "../core/disk/files.ts";
import type { ChildHandle } from "./contract.ts";
import { parseFrame } from "./frames.ts";
import type { Frame } from "./specs.ts";

const CLOSE_GRACE_MS = 5_000;

export type Launched = {
  readonly model: string;
  readonly reasoning: string | undefined;
  /** The config values it was launched with, as one comparable text. */
  readonly config?: string | undefined;
};

// One long-lived harness process and the frames it writes. Every frame goes to whoever listens
// at that moment; a listener is registered before the frame it waits for is written.
export type RpcChild = {
  readonly child: ChildHandle;
  readonly launched: Launched;
  readonly alive: () => boolean;
  readonly listen: (listener: (frame: Frame) => void) => () => void;
  /** Writes one frame; false when the harness has already exited. */
  readonly send: (frame: Frame) => boolean;
  /**
   * Resolves with the first value `pick` returns for a frame, or undefined once the child has
   * exited and every frame it wrote has reached the listeners. The exit alone may come first:
   * stdout is a file the tail reads after the process is gone.
   */
  readonly expect: <T>(pick: (frame: Frame) => T | undefined) => Promise<T | undefined>;
  readonly stop: () => Promise<void>;
  /** The turn ended: what the child's rewriting still holds reaches the listeners before this resolves. */
  readonly flush: () => Promise<void>;
};

// A drain failure rejects exited only after the process is gone. Cleanup observes
// either result; callers still read the original failure from child.exited.
export const onChildEnd = (
  child: ChildHandle,
  cleanup: () => void | Promise<void>,
): Promise<void> => child.exited.then(cleanup, cleanup);

export const startRpcChild = (child: ChildHandle, launched: Launched): RpcChild => {
  const listeners = new Set<(frame: Frame) => void>();
  let alive = true;
  const gone = onChildEnd(child, () => {
    alive = false;
  });
  let read = 0;
  const reached = new Set<{ readonly count: number; readonly done: () => void }>();
  const delivered = (async () => {
    for await (const line of child.lines) {
      read += 1;
      const frame = parseFrame(line);
      if (frame !== undefined) for (const listener of [...listeners]) listener(frame);
      // The writer counts lines, including diagnostics that produce no frame.
      for (const wait of [...reached])
        if (read >= wait.count) {
          reached.delete(wait);
          wait.done();
        }
    }
  })();
  // Delivery that failed (a listener threw, the tail could not read) is over too: ended still
  // resolves, as the exit alone did, and the failure goes to the runner's log.
  const ended = Promise.allSettled([gone, delivered]).then(() => undefined);
  void delivered.catch((error: unknown) => {
    console.error("the harness's frames stopped reaching the turn:", error);
  });
  const listen = (listener: (frame: Frame) => void): (() => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };
  const send = (frame: Frame): boolean => {
    if (!alive || child.stdin === undefined) return false;
    try {
      child.stdin.write(`${JSON.stringify(frame)}\n`);
      return true;
    } catch (error) {
      if (hasCode(error, "EPIPE")) return false;
      throw error;
    }
  };
  const expect = <T>(pick: (frame: Frame) => T | undefined): Promise<T | undefined> => {
    const { promise, resolve } = Promise.withResolvers<T | undefined>();
    const drop = listen((frame) => {
      const value = pick(frame);
      if (value === undefined) return;
      drop();
      resolve(value);
    });
    void ended.then(() => {
      drop();
      resolve(undefined);
    });
    return promise;
  };
  // The harness ends its session when its input closes; one that does not is killed with its
  // whole group, so no child outlives the conversation.
  const stop = async (): Promise<void> => {
    if (!alive) return;
    child.stdin?.end();
    const timer = setTimeout(() => {
      signalGroup(child.pid, "SIGKILL");
    }, CLOSE_GRACE_MS);
    try {
      await child.exited;
    } finally {
      clearTimeout(timer);
    }
  };
  const flush = async (): Promise<void> => {
    const count = await child.flush?.();
    if (count === undefined || read >= count) return;
    const { promise, resolve } = Promise.withResolvers<void>();
    reached.add({ count, done: resolve });
    await Promise.race([promise, ended]);
  };
  return { child, launched, alive: () => alive, listen, send, expect, stop, flush };
};
