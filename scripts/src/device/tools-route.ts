import type { Settings } from "../core/env-secrets/env.ts";
import { readWithTools } from "./tools-calls.ts";
import { Refusal } from "../core/primitives/result.ts";
import { deliveryUnknown, outcomeOf, type Op } from "./omo-outcome.ts";
import type { ToolsRoute } from "./tools-calls.ts";

/** A call that changes an omo thread, whose answer was lost, says its delivery is unknown. */
export const unlessLost = async <T>(op: Op, run: () => Promise<T>): Promise<T> => {
  try {
    return await run();
  } catch (error) {
    if (!(error instanceof Refusal)) throw error;
    if (outcomeOf(op, error) === "unknown") throw deliveryUnknown(error);
    throw error;
  }
};

/** omo's thread tools have no call that withdraws a queued message, so none is asked. */
export const refuseRetract = (route: ToolsRoute): Promise<never> =>
  Promise.reject(
    new Refusal("unsupported", "An omo thread of the thread tools cannot withdraw a message.", {
      next_action: "Interrupt its turn with thread_interrupt, then send the correction.",
      details: {
        harness: "omo",
        reason: "retract_unsupported",
        thread: `${route.device}/${route.thread}`,
      },
    }),
  );

/** omo's thread tools answer their own requests, so none is raised here for a caller to answer. */
export const refuseRequests = (route: ToolsRoute): Promise<never> =>
  Promise.reject(
    new Refusal("unsupported", "An omo thread of the thread tools raises no requests here.", {
      details: {
        harness: "omo",
        reason: "requests_unsupported",
        thread: `${route.device}/${route.thread}`,
      },
    }),
  );

/** An omo thread of the thread tools offers no agent config options here. */
export const refuseConfig = (route: ToolsRoute): Promise<never> =>
  Promise.reject(
    new Refusal("unsupported", "An omo thread of the thread tools has no config options here.", {
      details: {
        harness: "omo",
        reason: "config_unsupported",
        thread: `${route.device}/${route.thread}`,
      },
    }),
  );

/** omo's thread tools stop no single entity of a turn, so none is asked. */
export const refuseEntities = (route: ToolsRoute): Promise<never> =>
  Promise.reject(
    new Refusal(
      "unsupported",
      "An omo thread of the thread tools cannot stop one entity of its turn.",
      {
        next_action: "Interrupt the turn with thread_interrupt instead.",
        details: {
          harness: "omo",
          reason: "entities_unsupported",
          thread: `${route.device}/${route.thread}`,
        },
      },
    ),
  );

/** An omo thread of the thread tools has no event stream here; its caller watches the thread. */
export const refuseEvents = async (
  settings: Settings,
  route: ToolsRoute,
  all_scope: boolean | undefined,
): Promise<never> => {
  const target = route.byId
    ? `${route.device}/${route.thread}`
    : (
        await readWithTools(settings, route, {
          thread: route.thread,
          max_bytes: 1,
          ...(all_scope === undefined ? {} : { all_scope }),
        })
      ).address;
  throw new Refusal("unsupported", "An omo thread of the thread tools has no event stream here.", {
    next_action: `Call tool.monitor({ type: "rpc", target: ${JSON.stringify(target)} }), or thread_read with wait_ms.`,
    details: { harness: "omo", reason: "events_unsupported", thread: target },
  });
};
