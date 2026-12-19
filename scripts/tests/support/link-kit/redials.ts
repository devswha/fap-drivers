import { expect, test } from "bun:test";
import { isRecord } from "../../../src/core/disk/files.ts";
import { Refusal } from "../../../src/core/primitives/result.ts";
import type { Delivered } from "../../../src/link/link.ts";
import { linkTo } from "../../../src/link/link.ts";
import type { PipePair } from "../fault-pipe.ts";
import { settle } from "../virtual-clock.ts";
import { answer, framesOn } from "./by-hand.ts";
import { cutStream } from "./exec-streams.ts";
import { helloBody, ROUTES, type Kit, type Route } from "./kit.ts";

// L32: a subscription its route keeps losing right after each redial heard its start is redialled
// a bounded number of times, each later redial after a longer pause on the kit's virtual clock,
// then ends with the loss, on the pipe route and on the per-call route. L33: a redial that stayed
// up longer than the longest pause ends that run, so a route lost only that seldom is never given
// up on.

const PAUSES = [1_000, 2_000, 4_000, 8_000];
const REDIALS = PAUSES.length + 1;
// Longer than the longest pause a run of redials waits.
const STAYED_UP = Math.max(...PAUSES) + 1_000;

// How a subscription ended: its refusal's code and phase, or `ended` when it ended on its own.
const endOf = (values: AsyncIterable<Delivered>): Promise<unknown> =>
  Array.fromAsync(values).then(
    () => "ended",
    (error: unknown) => {
      if (!(error instanceof Refusal)) return error;
      const link = error.body.details?.["link"];
      return { code: error.body.code, phase: isRecord(link) ? link["phase"] : undefined };
    },
  );

// Moves the kit's clock through each pause a redial is to wait, once a timer falls due within it,
// for as long as the subscription goes on; answers the pauses it moved through. Every other timer
// these clauses arm (a hello's, a request's) is 30 s or longer.
const pausesWaited = async ({ clock }: Kit, ending: Promise<unknown>): Promise<number[]> => {
  const waited: number[] = [];
  for (const pause of PAUSES) {
    const moved = clock.advance(pause).then(() => true);
    if (!(await Promise.race([moved, ending.then(() => false)]))) break;
    waited.push(pause);
  }
  return waited;
};

// A host that answers each subscription with its start and then cuts the pipe, for the first
// `cuts` pipes it serves; a later one ends the subscription.
const cuttingHost = (cuts: number) => {
  let served = 0;
  return async (pair: PipePair): Promise<void> => {
    served += 1;
    const cutting = served <= cuts;
    for await (const frame of framesOn(pair.far)) {
      if (!("id" in frame)) continue;
      const { id } = frame;
      if (frame.method === "hello") await answer(pair.far, { id, result: helloBody() });
      if (frame.method !== "subscribe") continue;
      await answer(pair.far, { id, result: { sub: id } });
      const cursor = { kind: "cursor", seq: 0 };
      await answer(pair.far, { method: "event", params: { sub: id, event: cursor } });
      if (cutting) pair.cut();
      else await answer(pair.far, { method: "end", params: { sub: id } });
    }
  };
};

const LOST = { code: "device_unavailable", phase: "unanswered" };

// A host that answers each subscription with its start and holds it, telling the test which pipe
// it holds, for as many pipes as `holds` has; the one served after them ends the subscription.
const holdingHost = (holds: readonly PromiseWithResolvers<PipePair>[]) => {
  let served = 0;
  return async (pair: PipePair): Promise<void> => {
    const held = holds[served];
    served += 1;
    for await (const frame of framesOn(pair.far)) {
      if (!("id" in frame)) continue;
      const { id } = frame;
      if (frame.method === "hello") await answer(pair.far, { id, result: helloBody() });
      if (frame.method !== "subscribe") continue;
      await answer(pair.far, { id, result: { sub: id } });
      const cursor = { kind: "cursor", seq: 0 };
      await answer(pair.far, { method: "event", params: { sub: id, event: cursor } });
      if (held === undefined) await answer(pair.far, { method: "end", params: { sub: id } });
      else held.resolve(pair);
    }
  };
};

export const redialClauses = (kit: () => Kit, routes: readonly Route[] = ROUTES) => {
  if (routes.includes("pipe"))
    test("L32 [pipe] a subscription lost right after each redial heard its start is redialled five times, after pauses of 1, 2, 4 and 8 s, then ends with the loss", async () => {
      const current = kit();
      const route = current.piped({ host: cuttingHost(REDIALS + 1) });
      const ending = endOf(route.link.subscribe({ thread: "t", all_scope: true }));

      const pauses = await pausesWaited(current, ending);

      expect({ ended: await ending, pauses, opened: route.opened.length }).toEqual({
        ended: LOST,
        pauses: PAUSES,
        opened: 1 + REDIALS,
      });
    });

  if (routes.includes("exec"))
    test("L32 [exec over ssh] a subscription lost right after each redial heard its start is redialled five times, after pauses of 1, 2, 4 and 8 s, then ends with the loss", async () => {
      const current = kit();
      const thread = await current.stored(current.reach.there.settings.stateDir, 2);
      const { settings, streams } = cutStream(current, 1, REDIALS + 1);
      const link = linkTo(settings, "peer", { clock: current.clock.clock });
      const asked = { thread, all_scope: true, from_seq: 3, until_idle: true };
      const ending = endOf(link.subscribe(asked));

      const pauses = await pausesWaited(current, ending);

      expect({ ended: await ending, pauses, streams: streams().length }).toEqual({
        ended: LOST,
        pauses: PAUSES,
        streams: 1 + REDIALS,
      });
      await link.close();
    });

  if (routes.includes("pipe"))
    test("L33 [pipe] a subscription lost each time a redial has stayed up longer than the longest pause is redialled at once every time, past five losses, and ends only as its host ends it", async () => {
      const current = kit();
      const holds = Array.from({ length: REDIALS + 1 }, () => Promise.withResolvers<PipePair>());
      const route = current.piped({ host: holdingHost(holds) });
      const ending = endOf(route.link.subscribe({ thread: "t", all_scope: true }));

      for (const { promise } of holds) {
        const pair = await promise;
        // The caller reads the start the host sent; then the pipe stays up past every pause.
        await settle();
        await current.clock.pass(STAYED_UP);
        pair.cut();
      }

      expect({ ended: await ending, opened: route.opened.length }).toEqual({
        ended: "ended",
        opened: holds.length + 1,
      });
    });
};
