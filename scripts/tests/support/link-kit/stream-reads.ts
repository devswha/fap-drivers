import { expect } from "bun:test";
import type { Settings } from "../../../src/core/env-secrets/env.ts";
import type { WatchLine } from "../../../src/core/calls/follow.ts";
import { Refusal } from "../../../src/core/primitives/result.ts";
import { savePointer } from "../../../src/device/pointers.ts";
import { pointerLines } from "../../../src/device/streams.ts";
import type { Delivered } from "../../../src/link/link.ts";

// What a stream clause reads of a subscription, on any route: the seq of each value, how the
// subscription ended, and the first line watch --all prints for a device thread.

export const seqOf = (value: Delivered): number | undefined =>
  value.kind === "cursor" || "seq" in value ? value.seq : undefined;

// The reason a subscription expected to end with a refusal ended with, or what it ended with.
export const endOf = (values: AsyncIterable<Delivered>): Promise<unknown> =>
  Array.fromAsync(values).then(
    () => undefined,
    (error: unknown) => (error instanceof Refusal ? error.body.details?.["reason"] : error),
  );

// The first line watch --all prints for an open pointer to `thread` on `device`: the notice, or,
// had the cut gone unsaid, an event of the subscription redialled after it.
export const firstWatchLine = async (settings: Settings, device: string, thread: string) => {
  await savePointer(settings.stateDir, {
    id: "p1",
    kind: "reach",
    reach: "ssh",
    device,
    harness: "echo",
    name: "afar",
    thread,
    idempotency_key: "k1",
    state: "open",
    last_seen: null,
  });
  const stop = new AbortController();
  const lines: WatchLine[] = [];
  for await (const line of pointerLines(settings, stop.signal)) {
    lines.push(line);
    stop.abort();
  }
  return lines;
};

export const startLostNotice = (device: string) => [
  { name: `${device}/afar`, notice: expect.stringContaining("before its start was known") },
];
