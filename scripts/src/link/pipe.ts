// What the pipe route is handed: a pipe that carries lines both ways, the provider that opens one
// to a device, and a clock. Each is injected, so a test drives a cut or a deadline by hand; the
// default clock below is the one place this route waits on real time.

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
};

/**
 * What opens a pipe to a device. A private one carries what a caller hands over in
 * `connect({ env })` to that device alone; any other is refused such a caller (link/stdio.ts).
 */
export type PipeProvider = {
  readonly name: string;
  readonly private: boolean;
  readonly open: (device: string) => Promise<Pipe>;
};

export type Clock = {
  readonly now: () => number;
  /** Resolves `ms` from now, or at once when `signal` aborts. */
  readonly after: (ms: number, signal?: AbortSignal) => Promise<void>;
};

export const systemClock: Clock = {
  now: () => Date.now(),
  after: (ms, signal) =>
    new Promise<void>((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      if (signal?.aborted === true) done();
      else signal?.addEventListener("abort", done, { once: true });
    }),
};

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
