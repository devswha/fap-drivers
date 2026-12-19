import type { Control } from "../../src/core/requests/controls.ts";
import { isRecord } from "../../src/core/disk/files.ts";
import type {
  ChildExit,
  ChildHandle,
  HarnessEvent,
  TurnIo,
} from "../../src/driver-kit/contract.ts";
import type { Clock } from "../../src/driver-kit/rpc-answers.ts";
import type { Frame } from "../../src/driver-kit/specs.ts";

// An in-process stand-in for one RPC child: `respond` sees each frame the driver writes and
// answers through `out`, which the driver reads as the child's next line.
export const scriptedChild = (respond: (frame: Frame, out: (frame: Frame) => void) => void) => {
  const queue: string[] = [];
  const sent: Frame[] = [];
  const waiters: { readonly type: string; readonly resolve: () => void }[] = [];
  const exit = Promise.withResolvers<ChildExit>();
  let wake: (() => void) | undefined;
  let ended = false;
  const out = (frame: Frame): void => {
    queue.push(JSON.stringify(frame));
    wake?.();
  };
  const lines = async function* (): AsyncGenerator<string> {
    for (;;) {
      const line = queue.shift();
      if (line !== undefined) yield line;
      else if (ended) return;
      else await new Promise<void>((resolve) => (wake = resolve));
    }
  };
  const handle: ChildHandle = {
    pid: 0,
    exited: exit.promise,
    stdin: {
      write: (text) => {
        const frame: unknown = JSON.parse(text);
        if (!isRecord(frame)) return;
        sent.push(frame);
        for (const waiter of waiters.filter((entry) => entry.type === frame["type"]))
          waiter.resolve();
        respond(frame, out);
      },
      end: () => {
        ended = true;
        wake?.();
        exit.resolve({ code: 0, signal: null });
      },
    },
    lines: lines(),
    stderr: async () => "",
  };
  /** Resolves once the driver writes a frame of this type. */
  const wrote = (type: string): Promise<void> => {
    const { promise, resolve } = Promise.withResolvers<void>();
    waiters.push({ type, resolve });
    return promise;
  };
  return { handle, out, sent, wrote };
};

/** A clock whose waits end only when the test says so. */
export const manualClock = () => {
  const waits: (() => void)[] = [];
  const first = Promise.withResolvers<void>();
  const clock: Clock = {
    sleep: (_ms, signal) =>
      new Promise((resolve) => {
        waits.push(resolve);
        first.resolve();
        signal.addEventListener("abort", () => resolve(), { once: true });
      }),
  };
  return {
    clock,
    slept: first.promise,
    advance: () => {
      for (const wait of waits.splice(0)) wait();
    },
  };
};

export const ioFor = (
  child: ChildHandle,
  events: HarnessEvent[],
  controls: AsyncIterable<Control> = (async function* () {})(),
): TurnIo => ({
  emit: (event) => events.push(event),
  recorded: async () => ({ lines: [], stderr: "", steps: [] }),
  record: async () => undefined,
  session: () => undefined,
  spawn: () => child,
  interrupted: new AbortController().signal,
  interruptAnswered: async () => undefined,
  interruptTaken: () => undefined,
  steers: (async function* () {})(),
  controls,
});
