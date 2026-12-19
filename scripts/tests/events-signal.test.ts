import { afterEach, beforeEach, expect, test } from "bun:test";
import { cp } from "node:fs/promises";
import { basename } from "node:path";
import { eventsFile } from "../src/core/events/events.ts";
import { ThreadId } from "../src/core/primitives/ids.ts";
import { threadPath } from "../src/core/thread-store/store.ts";
import { quietAll, WAIT_MS } from "./support/client.ts";
import { replyLines } from "./support/link-kit/kit.ts";
import { makeReach, type Reach } from "./support/reach.ts";
import { makeRig, type Rig } from "./support/rig.ts";

// A consumer stops events() from another task with the signal it passed: the stream ends, and a
// next() still waiting resolves done, for a thread here and for one on another machine.

let rig: Rig;
let reach: Reach;

beforeEach(() => {
  rig = makeRig();
  reach = makeReach(rig, "ssh");
});

afterEach(async () => {
  rig.release();
  await quietAll(reach.there);
  rig.dispose();
});

// A thread holding one reply, kept here or on the other machine, named as events() takes it.
const stored = async (where: "here" | "there"): Promise<string> => {
  const dir = await rig.thread({ mode: "print" });
  await Bun.write(eventsFile(dir), replyLines(1, 1));
  const thread = basename(dir);
  if (where === "here") return thread;
  await cp(dir, threadPath(reach.there.settings.stateDir, ThreadId(thread)), { recursive: true });
  return `far-box/${thread}`;
};

// What `next` settled with, or "waiting" when it had not within `ms`.
const within = async <T>(next: Promise<T>, ms: number): Promise<T | "waiting"> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<"waiting">((resolve) => {
    timer = setTimeout(() => resolve("waiting"), ms);
  });
  try {
    return await Promise.race([next, late]);
  } finally {
    clearTimeout(timer);
  }
};

for (const where of ["here", "there"] as const)
  test(`events() on a thread ${where} ends when its signal fires, and a next() still waiting resolves done`, async () => {
    const thread = await stored(where);
    const stop = new AbortController();
    const client = reach.client();
    const events = client.events({ thread, all_scope: true, replay: true, signal: stop.signal });
    const iterator = events[Symbol.asyncIterator]();
    // The client's close() ends the stream whatever happens, so a case that fails leaves no reach.
    try {
      const first = await iterator.next();
      const waiting = iterator.next();

      stop.abort();

      const ended = await within(waiting, WAIT_MS);
      expect({ first: first.done === true ? "done" : first.value.kind, ended }).toEqual({
        first: "assistant",
        ended: { done: true, value: undefined },
      });
    } finally {
      await client.close();
    }
  });
