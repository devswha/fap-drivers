// What the pipe route is handed: a pipe that carries lines both ways, the provider that opens one
// to a device, and a clock. Each is injected, so a test drives a cut or a deadline by hand; the
// default clock (core/primitives/clock.ts, which the core's watch waits on too) is the one place this route
// waits on real time.

/** How the process behind a pipe exited, for a pipe a process stands behind. */
export type Exit = {
  readonly code: number;
  /** How many bytes it wrote on its stdout over its whole life. */
  readonly stdout_bytes: number;
  /** The tail of what it wrote on its stderr. */
  readonly stderr: string;
};

/** One ordered two-way channel of lines to the far end. A line carries no newline. */
export type Pipe = {
  /** Resolves once the whole line is written; rejects when the pipe ended before it was. */
  readonly write: (line: string) => Promise<void>;
  /** Each complete line from the far end until the pipe ends; a line cut short is never one. */
  readonly lines: AsyncIterable<string>;
  /** Ends the pipe from this end: `lines` ends and a later write rejects. */
  readonly close: () => Promise<void>;
  /** Settles once the pipe has ended, with how its process exited when one stood behind it. */
  readonly ended: Promise<Exit | undefined>;
  /**
   * Whether a call or a subscription waits on the pipe. A pipe a process stands behind keeps this
   * process alive only while one does, so an idle pipe never holds a finished script open.
   */
  readonly hold?: (busy: boolean) => void;
};

/**
 * What opens a pipe to `link serve` on another machine: `open(device)` answers the pipe, or
 * nothing for a device it does not serve (link/line.ts refuses that as `not_served`). A private
 * one reaches that device alone, so what a client made with connect({ env }) hands over may cross
 * it; one that is not private refuses such a client before it is opened (link/stdio.ts). The
 * providers this skill ships (link/providers.ts) and the ones a caller passes to
 * connect({ pipes }) are this one type.
 */
export type PipeProvider = {
  readonly name: string;
  readonly private: boolean;
  readonly open: (device: string) => Promise<Pipe | undefined>;
};

/**
 * How long a pipe may carry nothing before it is let go: its host then says goodbye
 * (link/serve.ts), and its caller sends it no new request (link/session.ts).
 */
export const IDLE_MS = 60_000;

export const logEndFailure = (error: unknown): void => {
  console.error("fap-drivers: a pipe of the link could not be ended:", error);
};

/**
 * Lets the ending of a pipe run on with nobody waiting for it. Ending a pipe can fail (a process
 * that cannot be signalled, a stdin that cannot be ended); with no one to answer, the failure is
 * written to stderr instead of escaping as an unhandled rejection, which would end this process.
 */
export const unwaited = (ending: Promise<unknown>): void => {
  ending.catch(logEndFailure);
};

export { systemClock, type Clock } from "../core/primitives/clock.ts";

/** The complete lines of a byte stream read as UTF-8; a last line without its newline is dropped. */
export async function* linesOf(chunks: AsyncIterable<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let rest = "";
  for await (const chunk of chunks) {
    // A character split across two chunks is held by the decoder until its last byte arrives.
    rest += decoder.decode(chunk, { stream: true });
    for (let at = rest.indexOf("\n"); at !== -1; at = rest.indexOf("\n")) {
      yield rest.slice(0, at);
      rest = rest.slice(at + 1);
    }
  }
}

/** This process's stdin and stdout as a pipe: the host's end of a pipe a process stands behind. */
export const stdioPipe = (): Pipe => {
  const reader = Bun.stdin.stream().getReader();
  const writer = Bun.stdout.writer();
  const { promise: ended, resolve: end } = Promise.withResolvers<undefined>();
  let closed = false;
  async function* chunks(): AsyncGenerator<Uint8Array> {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return;
        yield value;
      }
    } finally {
      end(undefined);
    }
  }
  return {
    write: async (line) => {
      if (closed) throw new Error("The pipe is closed.");
      await writer.write(`${line}\n`);
      await writer.flush();
    },
    lines: linesOf(chunks()),
    close: async () => {
      if (closed) return;
      closed = true;
      // A read still waiting on stdin ends with it, so the reader of `lines` stops.
      await reader.cancel();
      await writer.end();
      end(undefined);
    },
    ended,
  };
};
