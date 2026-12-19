import { resolveSettings } from "../core/env-secrets/env.ts";
import { isRecord, type Json } from "../core/disk/files.ts";
import { Refusal, type ErrorBody } from "../core/primitives/result.ts";
import { requireWholeId } from "../core/thread-store/target.ts";
import { PROTOCOL, versionedOp } from "../device/protocol.ts";
import { LOCAL } from "../device/reach.ts";
import { ENV_CARRIED } from "../ops/index.ts";
import { answerCall } from "./answer.ts";
import {
  callerFrame,
  encode,
  ERROR_REPLY,
  LINK_VERSIONS,
  type CallParams,
  type CallerFrame,
  type HostFrame,
  type SubscribeParams,
} from "./frames.ts";
import { localLink } from "./local.ts";
import { IDLE_MS, stdioPipe, systemClock, unwaited, type Clock, type Pipe } from "./pipe.ts";

// The host's end of the pipe route, what `cli.ts link serve` runs. Every call is answered by
// answer.ts with the flags the per-call route would have run it with, so each call builds its own
// settings from the env it carries and nothing here writes this process's environment. A call or
// a subscription that fails with an error of its own is answered with that error, as the per-call
// route's process for it would have failed alone, and the pipe serves on. A line that is no frame,
// a request id that does not increase, or anything before hello closes the pipe before it is
// dispatched. A server with no call and no subscription left for a minute says goodbye: it runs
// nothing more and answers each request it still reads as not dispatched, so the caller sends it
// again on a fresh pipe and none is lost to a pipe that ended under it. It keeps reading until the
// caller ends the pipe, or for a minute more.

/** How long a host that said goodbye keeps reading before it ends the pipe itself. */
const GOODBYE_MS = 60_000;

/** What answers a call; answer.ts, unless a test counts the calls. */
export type Answer = typeof answerCall;

type Send = (frame: HostFrame) => Promise<void>;
type Feed = { readonly grant: (n: number) => void; readonly stop: () => void };

// The command the per-call route runs for `op` (link/exec.ts), as answer.ts reads it.
const answerFrame = (answer: Answer, frame: CallParams): Promise<object> => {
  const { op, params, env_given, env, secrets, selector } = frame;
  const asked = env_given === undefined ? params : { ...params, env_given };
  const hasHanded = env !== undefined || secrets !== undefined;
  const input = hasHanded
    ? {
        params: asked,
        ...(env === undefined ? {} : { env }),
        ...(secrets === undefined ? {} : { secrets }),
      }
    : asked;
  const envelope = hasHanded ? ["--envelope"] : [];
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

type Settled = { readonly ok: Json } | { readonly failed: string };

// What an op answered, or the error of its own it failed with instead: that request's alone.
const settled = async (asked: () => Promise<object>): Promise<Settled> => {
  try {
    return { ok: objectOf(await asked()) };
  } catch (error) {
    return { failed: String(error) };
  }
};

// A subscription that failed with an error of its own, as the per-call route reports a process
// that died that way (device/subscription.ts): the device was unavailable, and said why.
const followFailed = (error: unknown): ErrorBody => ({
  code: "device_unavailable",
  message: "The thread could not be followed on its machine.",
  details: { output: String(error).slice(-400) },
});

const unshared = (versions: readonly number[]) => ({
  code: ERROR_REPLY.link_version,
  message: `This host speaks link ${LINK_VERSIONS.join(", ")}; the hello offered ${versions.join(", ")}.`,
  data: { versions: [...LINK_VERSIONS] },
});

const NOT_DISPATCHED = {
  code: ERROR_REPLY.not_dispatched,
  message: "The host had said goodbye and ran none of this request: send it on a fresh pipe.",
} as const;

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
      if (stop.signal.aborted) return;
      const body = error instanceof Refusal ? error.body : followFailed(error);
      await send({ method: "end", params: { sub, error: body } });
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

/** Serves one pipe until it ends, is closed, breaks the protocol, or said goodbye a minute ago. */
export const serveLink = async (
  pipe: Pipe,
  clock: Clock,
  answer: Answer = answerCall,
): Promise<void> => {
  const work = new Map<number, Promise<void>>();
  const feeds = new Map<number, Feed>();
  const dropped = new Set<number>();
  let defect: unknown;
  let greeted = false;
  let leaving = false;
  // A reply the pipe no longer takes has no reader left; the pipe is closed so serving ends.
  const send: Send = (frame) =>
    pipe.write(encode(frame)).catch(async () => {
      await pipe.close();
    });
  // Before hello nothing can be on its way that ending the pipe would lose. After it, an idle host
  // says goodbye, and ends the pipe itself only once the caller had a minute more to end it.
  let idle: AbortController | undefined;
  const settle = (): void => {
    if (leaving) return;
    if (work.size > 0) {
      idle?.abort();
      idle = undefined;
      return;
    }
    if (idle !== undefined) return;
    const own = new AbortController();
    idle = own;
    unwaited(
      (async () => {
        await clock.after(IDLE_MS, own.signal);
        if (own.signal.aborted) return;
        if (greeted) {
          leaving = true;
          await clock.after(GOODBYE_MS, own.signal);
          if (own.signal.aborted) return;
        }
        await pipe.close();
      })(),
    );
  };
  // A defect is the server's own bug: it ends serving and is thrown once the pipe is closed.
  const track = (id: number, job: Promise<void>): void => {
    const done = job
      .catch((error: unknown) => {
        defect ??= error;
        unwaited(pipe.close());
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
    if (frame.method === "close") {
      // Answered, and serving ends once what is under way has settled.
      track(id, send({ id, result: {} }));
      return false;
    }
    if (leaving) {
      track(id, send({ id, error: NOT_DISPATCHED }));
      return true;
    }
    if (frame.method === "hello") {
      if (frame.params.versions.some((version) => LINK_VERSIONS.includes(version))) {
        track(id, hello(id));
        return true;
      }
      // No version in common: answered, and nothing after it on this pipe is dispatched.
      track(id, send({ id, error: unshared(frame.params.versions) }));
      return false;
    }
    if (frame.method === "call") {
      track(id, called(id, frame.params));
      return true;
    }
    const { feed, run } = feedOf(id, frame.params, send);
    feeds.set(id, feed);
    track(id, run(send({ id, result: { sub: id } })));
    return true;
  };
  const called = async (id: number, params: CallParams): Promise<void> => {
    const answered = await settled(() => answerFrame(answer, params));
    if (dropped.has(id)) return;
    if ("ok" in answered) await send({ id, result: answered.ok });
    else await send({ id, error: { code: ERROR_REPLY.failed, message: answered.failed } });
  };
  const hello = async (id: number): Promise<void> => {
    const answered = await settled(() => answer("hello", {}, ["--device", LOCAL], "call"));
    if ("failed" in answered)
      return send({ id, error: { code: ERROR_REPLY.failed, message: answered.failed } });
    const { kind, ...body } = answered.ok;
    if (kind === "ok") return send({ id, result: body });
    const error = isRecord(body["error"]) ? body["error"] : {};
    const message = typeof error["message"] === "string" ? error["message"] : "hello failed";
    return send({ id, error: { code: ERROR_REPLY.failed, message, data: error } });
  };
  let last = 0;
  // A for-await break joins return() before finally, but return may need EOF.
  let reader: AsyncIterator<string> | undefined;
  settle();
  try {
    reader = pipe.lines[Symbol.asyncIterator]();
    for (;;) {
      const line = await reader.next();
      if (line.done) {
        reader = undefined;
        break;
      }
      const frame = callerFrame(line.value);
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
    leaving = true;
    idle?.abort();
    try {
      for (const feed of feeds.values()) feed.stop();
      await Promise.all(work.values());
      await pipe.close();
    } finally {
      await reader?.return?.();
    }
  }
  if (defect !== undefined) throw defect;
};

/** Serves this process's stdin and stdout: the far end of a pipe a process stands behind. */
export const serveStdio = (): Promise<void> => serveLink(stdioPipe(), systemClock);
