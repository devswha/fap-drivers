import type { Settings } from "../core/env-secrets/env.ts";
import type { Json } from "../core/disk/files.ts";
import { Refusal, type ErrorBody, type Result } from "../core/primitives/result.ts";
import { execLink, type CallLimits, type ExecOptions } from "./exec.ts";
import { withLastSeen } from "./last-seen.ts";
import type { Delivered, Link, Subscribe } from "./link.ts";
import { linkFailure, refusedStream, type LinkRoute } from "./outcome.ts";
import { systemClock, type Clock } from "./pipe.ts";
import { scoped } from "./scope.ts";
import { choiceFor, letGo } from "./select.ts";
import { lineLink } from "./stdio.ts";

// The link route selection hands out (link/select.ts): each call rides the route its caller takes
// to the device, as chosen at that call. A call that cannot be sent chooses nothing: one on a
// closed link answers link_closed, and one stopped before it began answers aborted; either names
// the route this link last rode, or none. Closing it ends what it holds, as every route's close
// does: the per-call route's calls under way, and its caller's pipe to the device, which that
// caller's next call opens afresh. A call and a subscription also stop when their client is
// closed (scope.ts); a subscription on the pipe takes only this link's close for its own, so one
// whose pipe another link ended goes on as from a pipe that died (subscribe.ts). Every refusal of
// a call, a hello or a subscription that never reached the device leaves here saying when that
// device was last seen (last-seen.ts).

const DONE: IteratorReturnResult<undefined> = { done: true, value: undefined };

// A subscription on the route chosen at its first next(). Its return() reaches the subscription
// under it at once, a next() still waiting on it included, as each route's own does; one handed
// out before its link was closed and first read after that ends there.
const deferred = (
  chosen: () => Promise<Link>,
  params: Subscribe,
  closed: () => boolean,
): AsyncIterableIterator<Delivered> => {
  let opening: Promise<AsyncIterator<Delivered> | undefined> | undefined;
  let returned = false;
  const open = () =>
    (opening ??=
      closed() || returned
        ? Promise.resolve(undefined)
        : chosen().then((link) => link.subscribe(params)[Symbol.asyncIterator]()));
  const iterator: AsyncIterableIterator<Delivered> = {
    next: async () => {
      const under = await open();
      return under === undefined ? DONE : under.next();
    },
    return: async () => {
      returned = true;
      const under = await opening?.catch(() => undefined);
      await under?.return?.();
      return DONE;
    },
    [Symbol.asyncIterator]: () => iterator,
  };
  return iterator;
};

/** The link to `device` over the route its caller takes (see above). */
export const selectedLink = (
  settings: Settings,
  device: string,
  options: ExecOptions = {},
): Link => {
  const exec = execLink(settings, device, options);
  const clock: Clock = {
    now: options.clock?.now ?? systemClock.now,
    after: options.clock?.after ?? systemClock.after,
  };
  let rode: LinkRoute | null = null;
  let closing: Promise<void> | undefined;
  const refused = (reason: "aborted" | "link_closed") =>
    linkFailure(device, "not_reached", reason, undefined, rode);
  const chosen = async (): Promise<Link> => {
    const choice = await choiceFor(settings, device, clock);
    rode = choice.route;
    if (choice.route === "exec") return exec;
    return lineLink(settings, choice.line, () => closing !== undefined);
  };
  const seen = (failure: ErrorBody) => withLastSeen(settings.stateDir, device, failure);
  const told = async (error: unknown): Promise<never> => {
    if (!(error instanceof Refusal)) throw error;
    const body = await seen(error.body);
    throw body === error.body ? error : new Refusal(body.code, body.message, body);
  };
  const sent = async (op: string, params: Json, limits?: CallLimits): Promise<Result<Json>> => {
    if (closing !== undefined) return { kind: "error", error: refused("link_closed").body };
    if (limits?.signal?.aborted === true) return { kind: "error", error: refused("aborted").body };
    const stops = scoped(settings, limits ?? {});
    let link: Link;
    try {
      link = await chosen();
    } catch (error) {
      if (!(error instanceof Refusal)) throw error;
      return { kind: "error", error: error.body };
    }
    return link.call(op, params, stops);
  };
  const subscribed = (params: Subscribe): AsyncIterableIterator<Delivered> =>
    closing === undefined
      ? deferred(chosen, scoped(settings, params), () => closing !== undefined)
      : refusedStream(refused("link_closed"));
  return {
    call: async (op, params, limits) => {
      const reply = await sent(op, params, limits);
      return reply.kind === "error" ? { kind: "error", error: await seen(reply.error) } : reply;
    },
    hello: async () => {
      try {
        if (closing !== undefined) throw refused("link_closed");
        return await (await chosen()).hello();
      } catch (error) {
        return told(error);
      }
    },
    subscribe: (params) => {
      const under = subscribed(params);
      const iterator: AsyncIterableIterator<Delivered> = {
        next: () => under.next().catch(told),
        return: async () => (await under.return?.()) ?? DONE,
        [Symbol.asyncIterator]: () => iterator,
      };
      return iterator;
    },
    close: () => {
      closing ??= (async () => {
        await exec.close();
        await letGo(settings, device);
      })();
      return closing;
    },
  };
};
