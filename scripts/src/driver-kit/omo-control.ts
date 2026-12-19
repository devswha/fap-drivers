import type { Driver, Host, ThreadContext } from "./contract.ts";
import { answerOrLost, changeRefused, openRelay, placeFor, type Relay } from "./relay-sdk.ts";
import { scoped } from "./relay-turn.ts";
import { asText, type Json } from "../core/disk/files.ts";
import { assertNever, Refusal } from "../core/primitives/result.ts";
import { deliveryUnknown } from "../device/omo-outcome.ts";

// The calls of an omo thread that run outside a turn: interrupt an idle session, close it, and
// change its model. Each is one thread SDK call, on a relay opened for it and disposed after.

export const withRelay = async <T>(
  binary: string,
  host: Host,
  act: (relay: Relay) => Promise<T>,
): Promise<T> => {
  const relay = await openRelay(placeFor(binary, host.env, host.home));
  try {
    return await act(relay);
  } finally {
    await relay.dispose();
  }
};

const command = async (
  thread: ThreadContext,
  host: Host,
  op: "interrupt" | "close",
): Promise<Json | undefined> => {
  const ref = thread.session?.id;
  if (ref === undefined) return undefined;
  const call = op === "interrupt" ? "thread_interrupt" : "thread_close";
  const answer = await withRelay(thread.binary, host, (relay) =>
    answerOrLost(relay.call(call, { thread: scoped(thread, ref), all_scope: true })),
  );
  if (
    answer.kind === "error" ||
    (op === "interrupt" && typeof answer.json["interrupted"] !== "boolean")
  ) {
    throw changeRefused(answer, call, op);
  }
  return answer.json;
};

export const reconfigure: NonNullable<Driver["reconfigure"]> = async (thread, change, host) => {
  const ref = thread.session?.id;
  if (ref === undefined) return;
  switch (change.kind) {
    case "model": {
      const target = scoped(thread, ref);
      const answer = await withRelay(thread.binary, host, (relay) =>
        answerOrLost(
          relay.call("thread_set_model", { thread: target, model: change.model, all_scope: true }),
        ),
      );
      if (answer.kind === "error") throw changeRefused(answer, "thread_set_model", "set_model");
      break;
    }
    case "reasoning":
      throw new Refusal("unsupported", "The relay sets the reasoning level only at open.", {
        next_action: "close this thread and create one with the reasoning you want",
      });
    default:
      assertNever(change);
  }
};

export const interruptIdle: NonNullable<Driver["interrupt_idle"]> = async (thread, host) =>
  (await command(thread, host, "interrupt"))?.["interrupted"] === true;

// Only omo's `closed: true` closes the session. `closed: false` is its definite answer that it
// did not (a session that is not live there); an answer without the field may have closed it.
export const closeSession: NonNullable<Driver["close_thread"]> = async (thread, host) => {
  const answer = await command(thread, host, "close");
  if (answer === undefined || answer["closed"] === true) return;
  if (answer["closed"] === false) {
    const reason = asText(answer["reason"]);
    throw new Refusal(
      "harness_unavailable",
      `omo did not close the session (${reason ?? "no reason given"}).`,
      {
        next_action:
          "The thread is unchanged; read it, and close it again when omo can close its session.",
        details: {
          reason: "close_declined",
          ...(reason === undefined ? {} : { omo_reason: reason }),
        },
      },
    );
  }
  throw deliveryUnknown(
    new Refusal("harness_unavailable", "omo did not say whether it closed the session."),
  );
};
