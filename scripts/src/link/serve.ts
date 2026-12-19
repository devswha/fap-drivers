import { resolveSettings } from "../core/env.ts";
import { isRecord, type Json } from "../core/files.ts";
import { Refusal } from "../core/result.ts";
import { requireWholeId } from "../core/target.ts";
import { PROTOCOL, versionedOp } from "../device/protocol.ts";
import { LOCAL } from "../device/reach.ts";
import { ENV_CARRIED } from "../ops/index.ts";
import { answerCall } from "./answer.ts";
import {
  callerFrame,
  encode,
  type CallParams,
  type CallerFrame,
  type HostFrame,
  type SubscribeParams,
} from "./frames.ts";
import { localLink } from "./local.ts";
import { stdioPipe, systemClock, type Clock, type Pipe } from "./pipe.ts";

// The host's end of the pipe route, what `cli.ts link serve` will run. Every call is answered by
// answer.ts with the flags the per-call route would have run it with, so each call builds its own
// settings from the env it carries and nothing here writes this process's environment. A line
// that is no frame, a request id that does not increase, or anything before hello closes the pipe
// before it is dispatched. A server with no call and no subscription left exits after a minute.

export const IDLE_MS = 60_000;

/** What answers a call; answer.ts, unless a test counts the calls. */
export type Answer = typeof answerCall;

type Send = (frame: HostFrame) => Promise<void>;
type Feed = { readonly grant: (n: number) => void; readonly stop: () => void };

// The command the per-call route runs for `op` (link/exec.ts), as answer.ts reads it.
const answerFrame = (answer: Answer, frame: CallParams): Promise<object> => {
  const { op, params, env_given, env, selector } = frame;
  const asked = env_given === undefined ? params : { ...params, env_given };
  const input = env === undefined ? asked : { params: asked, env };
  const envelope = env === undefined ? [] : ["--envelope"];
  if (versionedOp(op)) {
    const chosen = selector === undefined ? [] : ["--selector", selector];
    return answer(op, input, ["--protocol", PROTOCOL, ...chosen, ...envelope], "forward");
  }
  if (ENV_CARRIED.includes(op)) return answer(op, input, envelope, "call-forwarded");
  return answer(op, input, ["--device", LOCAL, ...envelope], "call");
};

// What answer.ts answers is the JSON object its command line prints.
const objectOf = (answered: object): Json => {
  if (isRecord(answered)) return answered;
  throw new TypeError(`answer.ts answered what is no JSON object: ${JSON.stringify(answered)}`);
};

// One subscription, sending no more events than the caller has granted credit for.
const feedOf = (sub: number, params: SubscribeParams, send: Send) => {
  const stop = new AbortController();
  let credit = 0;
  let wake: (() => void) | undefined;
  const granted = async (): Promise<boolean> => {
    for (;;) {
      if (stop.signal.aborted) return false;
      if (credit > 0) return true;
      await new Promise<void>((resolve) => {
        wake = resolve;
      });
    }
  };
  const run = async (replied: Promise<void>): Promise<void> => {
    await replied;
    const { selector, thread, ...follow } = params;
    try {
      const target = selector === "exact" ? `local/${requireWholeId(thread)}` : thread;
      const link = localLink(resolveSettings());
      for await (const event of link.subscribe({
        ...follow,
        thread: target,
        signal: stop.signal,
      })) {
        if (!(await granted())) return;
        credit -= 1;
        await send({ method: "event", params: { sub, event } });
      }
      if (!stop.signal.aborted) await send({ method: "end", params: { sub } });
    } catch (error) {
      if (!(error instanceof Refusal)) throw error;
      if (!stop.signal.aborted) await send({ method: "end", params: { sub, error: error.body } });
    }
  };
  const feed: Feed = {
    grant: (n) => {
      credit += n;
      wake?.();
    },
    stop: () => {
      stop.abort();
      wake?.();
    },
  };
  return { feed, run };
};

/** Serves one pipe until it ends, is closed, breaks the protocol, or has been idle a minute. */
export const serveLink = async (
  pipe: Pipe,
  clock: Clock,
  answer: Answer = answerCall,
): Promise<void> => {
  const work = new Map<number, Promise<void>>();
  const feeds = new Map<number, Feed>();
  const dropped = new Set<number>();
  let defect: unknown;
  // A reply the pipe no longer takes has no reader left; the pipe is closed so serving ends.
  const send: Send = (frame) =>
    pipe.write(encode(frame)).catch(async () => {
      await pipe.close();
    });
  let idle: AbortController | undefined;
  const settle = (): void => {
    if (work.size > 0) {
      idle?.abort();
      idle = undefined;
      return;
    }
    if (idle !== undefined) return;
    const own = new AbortController();
    idle = own;
    void clock.after(IDLE_MS, own.signal).then(async () => {
      if (!own.signal.aborted) await pipe.close();
    });
  };
  // A defect is the server's own bug: it ends serving and is thrown once the pipe is closed.
  const track = (id: number, job: Promise<void>): void => {
    const done = job
      .catch(async (error: unknown) => {
        defect ??= error;
        await pipe.close();
      })
      .finally(() => {
        work.delete(id);
        feeds.delete(id);
        dropped.delete(id);
        settle();
      });
    work.set(id, done);
    settle();
  };
  const dispatch = (frame: CallerFrame): boolean => {
    if (!("id" in frame)) {
      if (frame.method === "credit") feeds.get(frame.params.sub)?.grant(frame.params.n);
      else if (feeds.has(frame.params.id)) feeds.get(frame.params.id)?.stop();
      else if (work.has(frame.params.id)) dropped.add(frame.params.id);
      return true;
    }
    const { id } = frame;
    if (frame.method === "hello") {
      track(id, hello(id));
      return true;
    }
    if (frame.method === "call") {
      const answered = answerFrame(answer, frame.params);
      track(
        id,
        answered.then(async (result) => {
          if (!dropped.has(id)) await send({ id, result: objectOf(result) });
        }),
      );
      return true;
    }
    if (frame.method === "subscribe") {
      const { feed, run } = feedOf(id, frame.params, send);
      feeds.set(id, feed);
      track(id, run(send({ id, result: { sub: id } })));
      return true;
    }
    // close: answered, and serving ends once what is under way has settled.
    track(id, send({ id, result: {} }));
    return false;
  };
  const hello = async (id: number): Promise<void> => {
    const { kind, ...body } = objectOf(await answer("hello", {}, ["--device", LOCAL], "call"));
    if (kind === "ok") return send({ id, result: body });
    const error = isRecord(body["error"]) ? body["error"] : {};
    const message = typeof error["message"] === "string" ? error["message"] : "hello failed";
    return send({ id, error: { code: 1, message, data: error } });
  };
  let greeted = false;
  let last = 0;
  settle();
  try {
    for await (const line of pipe.lines) {
      const frame = callerFrame(line);
      if (frame === undefined) break;
      if ("id" in frame) {
        if (frame.id <= last) break;
        last = frame.id;
      }
      // hello comes first, and once.
      if (("id" in frame && frame.method === "hello") === greeted) break;
      greeted = true;
      if (!dispatch(frame)) break;
    }
  } finally {
    for (const feed of feeds.values()) feed.stop();
    await Promise.all(work.values());
    idle?.abort();
    await pipe.close();
  }
  if (defect !== undefined) throw defect;
};

/** Serves this process's stdin and stdout: the far end of a pipe a process stands behind. */
export const serveStdio = (): Promise<void> => serveLink(stdioPipe(), systemClock);
