import type { Json } from "../../../src/core/disk/files.ts";
import {
  callerFrame,
  encode,
  hostFrame,
  type CallerFrame,
  type CallerNote,
  type HostFrame,
  type Request,
} from "../../../src/link/frames.ts";
import type { Pipe } from "../../../src/link/pipe.ts";

// Either end of a pipe spoken by hand, for a clause that needs a host or a caller to do exactly
// what the clause says and nothing the SDK's own end would add.

/** The caller's frames as a host reads them. */
export async function* framesOn(far: Pipe): AsyncGenerator<CallerFrame> {
  for await (const line of far.lines) {
    const frame = callerFrame(line);
    if (frame !== undefined) yield frame;
  }
}

export const answer = (far: Pipe, frame: HostFrame): Promise<void> => far.write(encode(frame));

type Unnumbered<R = Request> = R extends Request ? Omit<R, "id"> : never;

/** A caller that numbers its requests and waits on what the host sends back. */
export const handCaller = (near: Pipe) => {
  let next = 1;
  const replies = new Map<number, (frame: HostFrame) => void>();
  const events = new Map<number, (event: Json) => void>();
  void (async () => {
    for await (const line of near.lines) {
      const frame = hostFrame(line);
      if (frame === undefined) continue;
      if (!("method" in frame)) replies.get(frame.id)?.(frame);
      else if (frame.method === "event") events.get(frame.params.sub)?.(frame.params.event);
    }
  })();
  return {
    request: async (frame: Unnumbered): Promise<HostFrame> => {
      const id = next++;
      const { promise, resolve } = Promise.withResolvers<HostFrame>();
      replies.set(id, resolve);
      await near.write(encode({ id, ...frame }));
      return promise;
    },
    note: (frame: CallerNote): Promise<void> => near.write(encode(frame)),
    /** The first event of subscription `sub`, once it arrives. */
    firstEvent: (sub: number): Promise<Json> => {
      const { promise, resolve } = Promise.withResolvers<Json>();
      events.set(sub, resolve);
      return promise;
    },
  };
};
