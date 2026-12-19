import { callerFrame, hostFrame, type CallerFrame, type HostFrame } from "../../src/link/frames.ts";
import {
  linesOf,
  type Clock,
  type Exit,
  type Pipe,
  type PipeProvider,
} from "../../src/link/pipe.ts";

// An in-memory pipe pair for the Link kit: the near end is the caller's, the far end the host's.
// Bytes cross it as a real pipe carries them, so the line reader under test receives them whole,
// one byte at a time (every character of more than one byte split between two reads), or cut. A
// fault strikes once, at the first line it matches: `before` refuses the caller's write and ends
// the pipe, `after` delivers the caller's line and then ends the pipe, `inside` delivers the first
// bytes of a host's line and then ends the pipe. Time is a clock that moves only when a test
// advances it.

export type Fault =
  | { readonly at: "before" | "after"; readonly when: (line: string) => boolean }
  | {
      readonly at: "inside";
      readonly when: (line: string) => boolean;
      /** How many bytes of the line (its newline included) still cross. */
      readonly keep: (bytes: number) => number;
    };

type Channel = AsyncIterable<Uint8Array> & {
  readonly push: (chunk: Uint8Array) => void;
  readonly end: () => void;
};

const channel = (): Channel => {
  const chunks: Uint8Array[] = [];
  let ended = false;
  let wake: (() => void) | undefined;
  const nudge = (): void => {
    const woken = wake;
    wake = undefined;
    woken?.();
  };
  return {
    push: (chunk) => {
      if (ended) return;
      chunks.push(chunk);
      nudge();
    },
    end: () => {
      ended = true;
      nudge();
    },
    async *[Symbol.asyncIterator]() {
      for (;;) {
        const chunk = chunks.shift();
        if (chunk !== undefined) yield chunk;
        else if (ended) return;
        else
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
      }
    },
  };
};

export type PipePair = {
  readonly near: Pipe;
  readonly far: Pipe;
  /** Every line the caller wrote whole, in order. */
  readonly sent: () => readonly string[];
  /** Every line the host wrote whole, in order. */
  readonly replied: () => readonly string[];
  /** Ends the pipe at both ends, as a dropped connection does. */
  readonly cut: () => void;
};

export type PairOptions = {
  readonly faults?: readonly Fault[];
  /** Every line crosses one byte at a time. */
  readonly bytewise?: boolean;
  /** How the process said to stand behind the pipe exits when it ends. */
  readonly exit?: Exit;
};

export const pipePair = (options: PairOptions = {}): PipePair => {
  const faults = [...(options.faults ?? [])];
  const toFar = channel();
  const toNear = channel();
  const sent: string[] = [];
  const replied: string[] = [];
  const encoder = new TextEncoder();
  let open = true;
  const { promise: ended, resolve } = Promise.withResolvers<Exit | undefined>();
  const cut = (): void => {
    if (!open) return;
    open = false;
    toFar.end();
    toNear.end();
    resolve(options.exit);
  };
  const strike = (side: "near" | "far", line: string): Fault | undefined => {
    const at = faults.findIndex(
      (fault) => (fault.at === "inside") === (side === "far") && fault.when(line),
    );
    return at === -1 ? undefined : faults.splice(at, 1)[0];
  };
  const deliver = (to: Channel, bytes: Uint8Array): void => {
    if (options.bytewise !== true) to.push(bytes);
    else for (const byte of bytes) to.push(Uint8Array.of(byte));
  };
  const ending = { close: () => Promise.resolve(cut()), ended };
  const near: Pipe = {
    ...ending,
    lines: linesOf(toNear),
    write: (line) => {
      if (!open) return Promise.reject(new Error("the pipe has ended"));
      const fault = strike("near", line);
      if (fault?.at === "before") {
        cut();
        return Promise.reject(new Error("the pipe ended before the line was written"));
      }
      deliver(toFar, encoder.encode(`${line}\n`));
      sent.push(line);
      if (fault?.at === "after") cut();
      return Promise.resolve();
    },
  };
  const far: Pipe = {
    ...ending,
    lines: linesOf(toFar),
    write: (line) => {
      if (!open) return Promise.reject(new Error("the pipe has ended"));
      const bytes = encoder.encode(`${line}\n`);
      const fault = strike("far", line);
      if (fault?.at === "inside") {
        deliver(toNear, bytes.slice(0, fault.keep(bytes.length)));
        cut();
        return Promise.reject(new Error("the pipe ended inside the line"));
      }
      deliver(toNear, bytes);
      replied.push(line);
      return Promise.resolve();
    },
  };
  return { near, far, sent: () => sent, replied: () => replied, cut };
};

/** A provider whose every open makes a fresh pair through `make`, kept for the test to read. */
export const pairsProvider = (make: () => PipePair, privacy = true) => {
  const opened: PipePair[] = [];
  const provider: PipeProvider = {
    name: "fault",
    private: privacy,
    open: () => {
      const pair = make();
      opened.push(pair);
      return Promise.resolve(pair.near);
    },
  };
  return { provider, opened };
};

export const callerFrames = (lines: readonly string[]): CallerFrame[] =>
  lines.map(callerFrame).filter((frame) => frame !== undefined);

export const hostFrames = (lines: readonly string[]): HostFrame[] =>
  lines.map(hostFrame).filter((frame) => frame !== undefined);

export const callOf =
  (op: string) =>
  (line: string): boolean => {
    const frame = callerFrame(line);
    return (
      frame !== undefined && "id" in frame && frame.method === "call" && frame.params.op === op
    );
  };

/** Lets every task already queued run, the event loop's own turns included; no time passes. */
export const settle = async (turns = 8): Promise<void> => {
  for (let turn = 0; turn < turns; turn += 1)
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
};

export const virtualClock = (start = Date.parse("2026-11-28T00:00:00.000Z")) => {
  let time = start;
  let timers: { readonly at: number; readonly fire: () => void }[] = [];
  const clock: Clock = {
    now: () => time,
    after: (ms, signal) =>
      new Promise<void>((resolve) => {
        if (signal?.aborted === true) return resolve();
        const timer = { at: time + ms, fire: resolve };
        timers.push(timer);
        signal?.addEventListener(
          "abort",
          () => {
            timers = timers.filter((each) => each !== timer);
            resolve();
          },
          { once: true },
        );
      }),
  };
  return {
    clock,
    pending: () => timers.length,
    /** Lets what is under way set its timers, moves time on by `ms`, and runs what that woke. */
    advance: async (ms: number): Promise<void> => {
      await settle();
      time += ms;
      const due = timers.filter((timer) => timer.at <= time).sort((a, b) => a.at - b.at);
      timers = timers.filter((timer) => timer.at > time);
      for (const timer of due) timer.fire();
      await settle();
    },
  };
};
