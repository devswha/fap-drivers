import type { Control } from "../../core/controls.ts";
import { asText, isRecord } from "../../core/files.ts";
import type { Frame, PeerIo } from "../../driver/specs.ts";
import type { AcpVersion } from "./capabilities.ts";
import { AcpError, call } from "./jsonrpc.ts";

// One entity of a running turn stopped without stopping the turn: a tool call or a terminal the
// agent marked cancellable (`capabilities.cancel` on its update) gets `tool_call/cancel` or
// `terminal/cancel`. An entity the agent never named is not_found; one it did not mark is refused
// before anything is sent. The marks are read from every update the child sends, whatever turn
// it is in, and kept for the child's life.

type Known = { readonly session: string; readonly cancellable: boolean };

const ENTITY_OF = {
  tool_call: {
    update: ["tool_call", "tool_call_update"],
    key: "toolCallId",
    method: "tool_call/cancel",
  },
  terminal: { update: ["terminal_update"], key: "terminalId", method: "terminal/cancel" },
} as const;

type Entity = keyof typeof ENTITY_OF;

export type EntityCanceller = {
  /** Reads one frame of the child's for the entities it names. */
  readonly observe: (frame: Frame) => void;
  /** Answers each cancel_entity control of the child's turns, until the child is gone. */
  readonly serve: (controls: AsyncIterable<Control>) => Promise<void>;
};

export const entityCanceller = (
  io: Pick<PeerIo, "ask">,
  version: AcpVersion = "v2",
): EntityCanceller => {
  const known = new Map<string, Known>();
  const keyOf = (entity: Entity, id: string): string => `${entity}:${id}`;
  const observe = (frame: Frame): void => {
    if (frame["method"] !== "session/update") return;
    const params = isRecord(frame["params"]) ? frame["params"] : {};
    const update = isRecord(params["update"]) ? params["update"] : {};
    const session = asText(params["sessionId"]) ?? "";
    for (const [entity, shape] of Object.entries(ENTITY_OF)) {
      const kind = asText(update["sessionUpdate"]) ?? "";
      const id = asText(update[shape.key]);
      if (id === undefined || !shape.update.some((each) => each === kind)) continue;
      const marks = isRecord(update["capabilities"]) ? update["capabilities"] : undefined;
      const key = keyOf(entity === "terminal" ? "terminal" : "tool_call", id);
      const before = known.get(key);
      known.set(key, {
        session,
        cancellable:
          marks === undefined ? (before?.cancellable ?? false) : isRecord(marks["cancel"]),
      });
    }
  };
  const cancel = async (control: Extract<Control, { kind: "cancel_entity" }>): Promise<void> => {
    const shape = ENTITY_OF[control.entity];
    const found = known.get(keyOf(control.entity, control.entity_id));
    // ACP v1 has no method that cancels one entity: the turn can only be interrupted whole.
    if (version === "v1") {
      await control.settle({
        ok: false,
        code: "unsupported",
        message: "ACP v1 has no method to cancel one entity; interrupt the turn instead.",
        reason: "entity_uncancellable",
      });
      return;
    }
    if (found === undefined) {
      await control.settle({
        ok: false,
        code: "not_found",
        message: `The agent named no ${control.entity} ${control.entity_id}.`,
        reason: "entity_unknown",
      });
      return;
    }
    if (!found.cancellable) {
      await control.settle({
        ok: false,
        code: "unsupported",
        message: `The agent does not offer to cancel ${control.entity} ${control.entity_id}.`,
        reason: "entity_uncancellable",
      });
      return;
    }
    try {
      await call(io.ask, shape.method, {
        sessionId: found.session,
        [shape.key]: control.entity_id,
      });
      await control.settle({ ok: true, result: { cancelled: true } });
    } catch (error) {
      // An agent that went away while it was asked answers nothing: the cancel is refused.
      if (!(error instanceof Error)) throw error;
      const refusedByAgent = error instanceof AcpError;
      await control.settle({
        ok: false,
        code: refusedByAgent ? "unsupported" : "harness_unavailable",
        message: refusedByAgent
          ? `The agent refused the cancel: ${error.message}`
          : `The agent did not answer the cancel: ${error.message}`,
        reason: refusedByAgent ? "entity_cancel_refused" : "agent_gone",
      });
    }
  };
  const serve = async (controls: AsyncIterable<Control>): Promise<void> => {
    for await (const control of controls)
      if (control.kind === "cancel_entity") await cancel(control);
  };
  return { observe, serve };
};
