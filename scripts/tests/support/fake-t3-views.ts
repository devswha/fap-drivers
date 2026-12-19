import { asNumber, asText, isRecord, type Json } from "../../src/core/disk/files.ts";
import { CAPABILITIES, itemView, viewOf, type Thread } from "./fake-t3-store.ts";

// The stand-in's answers that only read: orchestrator_capabilities, narrowed by its search the way
// T3 narrows it to the models whose id holds the term, and t3_thread_read's activity view, newest
// first without a position and in order after one.

export const capabilitiesFor = (args: Json): Json => {
  const term = asText(args["search"])?.toLowerCase();
  const providers = Array.isArray(CAPABILITIES["providers"])
    ? CAPABILITIES["providers"].filter(isRecord)
    : [];
  if (term === undefined) return CAPABILITIES;
  return {
    ...CAPABILITIES,
    providers: providers.map((provider) => ({
      ...provider,
      models: (Array.isArray(provider["models"]) ? provider["models"].filter(isRecord) : []).filter(
        (model) => String(model["id"]).toLowerCase().includes(term),
      ),
    })),
  };
};

export const readOf = (thread: Thread, args: Json): Json => {
  const after = asNumber(args["afterPosition"]);
  const limit = asNumber(args["limit"]) ?? 50;
  const items =
    after === undefined
      ? thread.items.toReversed().slice(0, limit)
      : thread.items.filter((item) => item.position > after).slice(0, limit);
  const next = items.at(-1)?.position ?? null;
  return {
    thread: viewOf(thread),
    recentRuns: thread.runs.toReversed().map((run) => ({ runId: run.runId, status: run.status })),
    items: items.map(itemView),
    nextPosition: next,
    hasMore: after !== undefined && thread.items.some((item) => item.position > (next ?? after)),
    earlierPosition: null,
  };
};
