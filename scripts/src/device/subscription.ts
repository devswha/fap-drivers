import { PROTOCOL, outdatedSkill } from "./protocol.ts";
import type { Settings } from "../core/env-secrets/env.ts";
import { parseJsonLine } from "../core/disk/files.ts";
import type { FollowOptions } from "../core/calls/follow.ts";
import { shown, type ThreadEvent } from "../core/events/progress.ts";
import { ERROR_CODES, Refusal } from "../core/primitives/result.ts";
import { parseEntry } from "../core/events/transcript.ts";
import { asNumber } from "../core/disk/files.ts";
import { reachLost } from "../link/outcome.ts";
import { quote, runOn, streamFrom, transportOf, type Output } from "./reach.ts";
import { REMOTE_CLI, TOOL_PATH, unavailable } from "./remote.ts";
import type { Route } from "./route.ts";
import type { WatchPolls } from "./watch-polls.ts";

// Where the device's events stand: every event after this `seq` is still to come.
type Cursor = { readonly kind: "cursor"; readonly seq: number };
type Delivered = ThreadEvent | Cursor;

/** One delivered value of a host's event stream as the caller reads it, whatever route carried it. */
export const deliveredOf = (line: string): Delivered | undefined => {
  const json = parseJsonLine(line);
  if (json?.["kind"] === "idle") return { kind: "idle" };
  const seq = asNumber(json?.["seq"]);
  if (json?.["kind"] === "cursor" && seq !== undefined) return { kind: "cursor", seq };
  const stored = parseEntry(line);
  // The device's host already chose the vocabulary, so whatever either one shows is handed on.
  return stored === undefined ? undefined : (shown(stored, 1) ?? shown(stored, 2));
};

/** How a route names its thread to the device: in every scope or not, by whole ID or by name. */
export const selectionOf = (route: Route) => ({
  all_scope:
    route.allScope === true || (route.allScope === undefined && route.pointer !== undefined),
  byId: route.byId === true || route.pointer !== undefined,
});

const selector = (route: Route) => {
  const { all_scope, byId } = selectionOf(route);
  return `--protocol ${PROTOCOL} ${all_scope ? "--all-scope" : ""} --selector ${byId ? "exact" : "bare"}`;
};

const flagsOf = (options: FollowOptions): string[] => [
  ...(options.replay === true ? ["--replay"] : []),
  ...(options.until_idle === true ? ["--until-idle"] : []),
  ...(options.from_seq === undefined ? [] : ["--from-seq", String(options.from_seq)]),
  ...(options.from_turn === undefined ? [] : ["--from-turn", quote(options.from_turn)]),
  ...(options.vocabulary === undefined ? [] : ["--vocabulary", String(options.vocabulary)]),
];

// The device's CLI says why it stopped on stderr as `<code>: <message>`; that refusal is the
// one handed on, and anything else is the reach lost, saying how far it got (link/outcome.ts).
export const streamFailure = (settings: Settings, device: string, output: Output): Refusal => {
  if (/^usage:|^unsupported: .*\bprotocol\b/m.test(output.stderr)) return outdatedSkill(device);
  const match = /^([a-z_]+): (.*)$/m.exec(output.stderr);
  const code = ERROR_CODES.find((known) => known === match?.[1]);
  if (code !== undefined) return new Refusal(code, match?.[2] ?? code, { details: { device } });
  return reachLost(transportOf(settings), device, output);
};

// herdr-core prints what a command wrote only once it has exited, so over it a subscription is a
// chain of short reads (`cli.ts poll`): each ends at its first new events, or with none after
// POLL_WAIT_MS, and prints them and then the `seq` it read up to, after which the next read
// starts. The first read answers at once, and its start goes first, as on every route: the `seq`
// before its first event, or, with none, the one it read up to. A read's end is the chain's own,
// never handed over.
const POLL_WAIT_MS = 60_000;
const POLL_TIMEOUT_S = 120;

const isCursor = (value: Delivered): value is Cursor => value.kind === "cursor";

/** Where the next short read starts: after `seq`, asking what the first one asked. */
export const nextPoll = (options: FollowOptions, seq: number): FollowOptions => ({
  ...(options.until_idle === true ? { until_idle: true } : {}),
  ...(options.vocabulary === undefined ? {} : { vocabulary: options.vocabulary }),
  from_seq: seq + 1,
});

async function* polled(
  settings: Settings,
  route: Route,
  options: FollowOptions,
  signal?: AbortSignal,
): AsyncGenerator<Delivered> {
  const stopped = (): boolean => signal?.aborted === true;
  let next = options;
  let wait = 0;
  let started = false;
  while (!stopped()) {
    const flags = [...flagsOf(next), "--wait-ms", String(wait)].join(" ");
    wait = POLL_WAIT_MS;
    const output = await runOn(settings, {
      device: route.device,
      script: `${TOOL_PATH}; exec bun ${REMOTE_CLI} stream poll ${quote(route.thread)} ${selector(route)} ${flags}`,
      timeout_s: POLL_TIMEOUT_S,
      ...(signal === undefined ? {} : { signal }),
    });
    if (stopped()) return;
    if (output.exit_code !== 0) throw streamFailure(settings, route.device, output);
    const read = output.stdout.split("\n").flatMap((text) => deliveredOf(text) ?? []);
    const end = read.findLast(isCursor);
    if (end === undefined) throw unavailable(route.device, `${output.stdout}${output.stderr}`);
    const events = read.filter((value) => !isCursor(value));
    if (!started) {
      started = true;
      const first = events.find((value) => "seq" in value);
      yield {
        kind: "cursor",
        seq: first !== undefined && "seq" in first ? first.seq - 1 : end.seq,
      };
    }
    for (const event of events) {
      yield event;
      if (event.kind === "idle") return;
    }
    next = nextPoll(options, end.seq);
  }
}

// A device thread's events and, before them, the `seq` they start after.
export async function* subscribed(
  settings: Settings,
  route: Route,
  options: FollowOptions,
  signal?: AbortSignal,
  watch?: WatchPolls,
): AsyncGenerator<Delivered> {
  if (transportOf(settings) === "hc") {
    if (watch !== undefined && signal !== undefined) yield* watch.subscribe(route, options, signal);
    else yield* polled(settings, route, options, signal);
    return;
  }
  const stopped = (): boolean => signal?.aborted === true;
  // A subscription stopped before it started starts no stream: a signal that has fired already
  // would never stop it.
  if (stopped()) return;
  const flags = [...flagsOf(options), "--cursor"].join(" ");
  const line = `${TOOL_PATH}; exec bun ${REMOTE_CLI} stream events ${quote(route.thread)} ${selector(route)} ${flags}`;
  const stream = streamFrom(settings, route.device, line);
  const stop = (): void => {
    void stream.stop();
  };
  signal?.addEventListener("abort", stop);
  try {
    for await (const text of stream.lines) {
      const delivered = deliveredOf(text);
      if (delivered !== undefined) yield delivered;
    }
    const output = await stream.exited;
    if (output.exit_code !== 0 && !stopped()) {
      throw streamFailure(settings, route.device, output);
    }
  } finally {
    signal?.removeEventListener("abort", stop);
    await stream.stop();
  }
}
