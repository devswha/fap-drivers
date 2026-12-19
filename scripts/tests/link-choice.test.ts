import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, type PipeProvider } from "../sdk.ts";
import { linkTo } from "../src/link/link.ts";
import { STALE_AFTER_MS } from "../src/link/record.ts";
import { closeLinks } from "../src/link/select.ts";
import { callerFrames, pipePair, type PipePair } from "./support/fault-pipe.ts";
import { answer, framesOn } from "./support/link-kit/by-hand.ts";
import { helloBody } from "./support/link-kit/kit.ts";

// How long a caller holds the route it chose to a device (link/select.ts), and how a client lets
// it go: a choice is decided again once it is as old as a link record is trusted, the pipe it held
// ended once nothing rides it, and a client's close() ends the pipes its caller holds.

let home = "";
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "link-choice-"));
});
afterEach(async () => {
  await closeLinks();
  rmSync(home, { recursive: true, force: true });
});

// In-memory pipes to "box", each answered by hand: its hello, then ok to every call. A close is
// left unanswered: the caller ends the pipe right after it.
const answering = () => {
  const pairs: PipePair[] = [];
  const provider: PipeProvider = {
    name: "memory",
    private: true,
    open: (device) => {
      if (device !== "box") return Promise.resolve(undefined);
      const pair = pipePair();
      pairs.push(pair);
      void (async () => {
        for await (const frame of framesOn(pair.far)) {
          if (!("id" in frame) || (frame.method !== "hello" && frame.method !== "call")) continue;
          const result = frame.method === "hello" ? helloBody() : { kind: "ok" };
          await answer(pair.far, { id: frame.id, result });
        }
      })();
      return Promise.resolve(pair.near);
    },
  };
  const closes = (pair: PipePair) =>
    callerFrames(pair.sent()).filter((frame) => "id" in frame && frame.method === "close").length;
  return { provider, pairs, closes };
};

const passing = (provider: PipeProvider) =>
  connect({ state_dir: join(home, "state"), home, env: {}, pipes: [provider] });

test("a route held as long as a link record is trusted is chosen again, and its pipe ended once nothing rides it", async () => {
  const { provider, pairs, closes } = answering();
  const { settings } = passing(provider);
  const start = Date.parse("2026-11-29T00:00:00.000Z");
  const opened: number[] = [];

  for (const offset of [0, STALE_AFTER_MS - 1, STALE_AFTER_MS]) {
    const link = linkTo(settings, "box", { clock: { now: () => start + offset } });
    expect((await link.call("thread_list", {})).kind).toBe("ok");
    opened.push(pairs.length);
  }

  expect({ opened, closed: pairs.map(closes) }).toEqual({ opened: [1, 1, 2], closed: [1, 0] });
});

test("a client's close() ends the pipes its caller holds, and its next call opens a fresh one", async () => {
  const { provider, pairs, closes } = answering();
  const client = passing(provider);
  await linkTo(client.settings, "box").call("thread_list", {});

  await client.close();
  const closed = pairs.map(closes);
  const next = await linkTo(client.settings, "box").call("thread_list", {});

  expect({ closed, next: next.kind, opened: pairs.length }).toEqual({
    closed: [1],
    next: "ok",
    opened: 2,
  });
});
