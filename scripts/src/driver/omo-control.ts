import type { Driver, Host, ThreadContext } from "./contract.ts";
import { changeRefused, isOk, runDirect, type Run } from "./relay-steps.ts";
import { asText, isRecord, type Json } from "../core/files.ts";
import { assertNever, Refusal } from "../core/result.ts";
import { deliveryUnknown } from "../device/omo-outcome.ts";

// The verbs of an omo thread that run outside a turn: interrupt an idle session, close it, and
// change its model. Each is one short `omo remote` command.

const omo = (thread: ThreadContext, host: Host): Run => runDirect(thread.binary, host.env);

const command = async (
  thread: ThreadContext,
  host: Host,
  verb: "interrupt" | "close",
): Promise<Json | undefined> => {
  const ref = thread.session?.id;
  if (ref === undefined) return undefined;
  const answer = await omo(thread, host)(["remote", verb, ref, "--json"]);
  if (
    !isOk(answer) ||
    !isRecord(answer.json) ||
    (verb === "interrupt" && typeof answer.json["interrupted"] !== "boolean")
  ) {
    throw changeRefused(answer, `omo remote ${verb}`, verb);
  }
  return answer.json;
};

export const reconfigure: NonNullable<Driver["reconfigure"]> = async (thread, change, host) => {
  const ref = thread.session?.id;
  if (ref === undefined) return;
  switch (change.kind) {
    case "model": {
      const answer = await omo(thread, host)(["remote", "model", ref, change.model, "--json"]);
      if (!isOk(answer)) {
        throw changeRefused(answer, "omo remote model", "set_model");
      }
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
