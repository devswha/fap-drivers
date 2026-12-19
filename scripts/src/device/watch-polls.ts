import type { FollowOptions } from "../core/calls/follow.ts";
import { Refusal } from "../core/primitives/result.ts";
import type { Delivered } from "../link/link.ts";
import type { Streamed } from "../link/host.ts";
import type { ReadBatch } from "./poll-many-on.ts";
import type { Route } from "./route.ts";
import { nextPoll, selectionOf } from "./subscription.ts";

type Member = {
  spec: Streamed;
  check: boolean;
  started: boolean;
  active: boolean;
  readonly feed: ReadableStreamDefaultController<Delivered>;
};

// A watcher owns one pump per resolved device. Clear pending checks before each exec, never
// afterwards: its reply cannot consume a concurrent wake. Don't abort and replace on refresh:
// hc can end its local reader before the remote process releases its slot.
export const watchPolls = (read: ReadBatch, wait: number, signal: AbortSignal) => {
  const devices = new Map<string, Set<Member>>();
  const running = new Map<string, Promise<void>>();
  const pump = async (device: string, members: Set<Member>) => {
    let token = "initial";
    while (!signal.aborted) {
      const ready = [...members].filter((m) => m.check || m.active);
      if (!ready.length) return;
      const fast = ready.some((m) => m.check);
      for (const m of ready) m.check = false;
      try {
        const answerBatch = await read(
          device,
          ready.map((m) => m.spec),
          fast ? 0 : wait,
          signal,
          token,
        );
        if (answerBatch.token !== token) {
          const scanned = new Set(ready);
          for (const member of members) if (!scanned.has(member)) member.check = true;
          token = answerBatch.token;
        }
        for (const [index, member] of ready.entries()) {
          if (!members.has(member) || signal.aborted) continue;
          const answer = answerBatch.rows[index];
          if (answer === undefined) throw new TypeError("Missing poll-many row.");
          if (answer instanceof Refusal) {
            members.delete(member);
            member.feed.error(answer);
            continue;
          }
          if (!member.started) {
            member.started = true;
            const first = answer.events.find((e) => "seq" in e);
            member.feed.enqueue({ kind: "cursor", seq: first ? first.seq - 1 : answer.seq });
          }
          for (const event of answer.events) member.feed.enqueue(event);
          member.spec = { ...member.spec, ...nextPoll(member.spec, answer.seq) };
          member.active = answer.active;
        }
      } catch (error) {
        for (const member of ready) {
          if (members.delete(member)) member.feed.error(error);
        }
      }
    }
  };
  const start = (device: string, members: Set<Member>) => {
    if (running.has(device) || signal.aborted) return;
    const work = Promise.resolve()
      .then(() => pump(device, members))
      .finally(() => {
        running.delete(device);
        if (!members.size) devices.delete(device);
        else if ([...members].some((m) => m.check || m.active)) start(device, members);
      });
    running.set(device, work);
  };
  return {
    refresh: () => {
      for (const [device, members] of devices) {
        for (const member of members) member.check = true;
        start(device, members);
      }
    },
    async *subscribe(
      route: Route,
      options: FollowOptions,
      end: AbortSignal,
    ): AsyncGenerator<Delivered> {
      if (end.aborted || signal.aborted) return;
      const members = devices.get(route.device) ?? new Set<Member>();
      devices.set(route.device, members);
      let remove = () => {};
      const stream = new ReadableStream<Delivered>({
        start(feed) {
          const member = {
            spec: { ...options, thread: route.thread, ...selectionOf(route) },
            active: false,
            started: false,
            check: true,
            feed,
          };
          members.add(member);
          remove = () => {
            if (!members.delete(member)) return;
            feed.close();
            if (!members.size && !running.has(route.device)) devices.delete(route.device);
          };
          start(route.device, members);
        },
      });
      end.addEventListener("abort", remove);
      try {
        yield* stream.values({ preventCancel: true });
      } finally {
        end.removeEventListener("abort", remove);
        remove();
      }
    },
    drained: () => Promise.all(running.values()),
  };
};

export type WatchPolls = ReturnType<typeof watchPolls>;
