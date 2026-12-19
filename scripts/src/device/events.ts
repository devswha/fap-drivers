import type { FollowOptions } from "../core/calls/follow.ts";
import type { Settings } from "../core/env-secrets/env.ts";
import type { ThreadEvent } from "../core/events/progress.ts";
import { Refusal } from "../core/primitives/result.ts";
import { linkTo } from "../link/link.ts";
import { callerQuiet } from "./caller-writers.ts";
import type { Route } from "./route.ts";
import { selectionOf } from "./subscription.ts";
import type { WatchPolls } from "./watch-polls.ts";

export const subscribeOn = (
  settings: Settings,
  route: Route,
  options: FollowOptions,
  signal?: AbortSignal,
  watch?: WatchPolls,
) =>
  linkTo(settings, route.device, watch && { watch }).subscribe({
    ...options,
    thread: route.thread,
    ...selectionOf(route),
    ...(signal && { signal }),
  });

// A host that predates a vocabulary ignores the flag instead of declining it.
const requireVocabulary = async (settings: Settings, route: Route, options: FollowOptions) => {
  if (options.vocabulary === undefined || options.vocabulary === 1) return;
  const hello = await linkTo(settings, route.device).hello();
  const served = "legacy" in hello ? [] : (hello.vocabularies ?? []);
  if (served.includes(options.vocabulary)) return;
  throw new Refusal(
    "unsupported",
    `The skill on ${route.device} does not serve event vocabulary ${options.vocabulary}.`,
    {
      next_action: "Update the skill on both machines with device(name).install().",
      details: { device: route.device, reason: "vocabulary_unsupported" },
    },
  );
};

export async function* deviceEvents(
  settings: Settings,
  route: Route,
  options: FollowOptions,
  signal?: AbortSignal,
): AsyncGenerator<ThreadEvent> {
  await requireVocabulary(settings, route, options);
  let next = options;
  for (;;) {
    const before =
      options.until_idle === true ? await callerQuiet(settings.stateDir, signal) : undefined;
    let retry = false;
    for await (const delivered of subscribeOn(settings, route, next, signal)) {
      if (delivered.kind === "cursor" || "seq" in delivered)
        next = { ...options, from_seq: delivered.seq + 1 };
      if (
        delivered.kind === "idle" &&
        before !== undefined &&
        before !== (await callerQuiet(settings.stateDir, signal))
      ) {
        retry = true;
        break;
      }
      if (delivered.kind !== "cursor") yield delivered;
    }
    if (!retry || signal?.aborted) return;
  }
}
