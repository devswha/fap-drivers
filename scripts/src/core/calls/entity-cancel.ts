import type { Infer } from "../../../vendor/surface/index.ts";
import type { inputs } from "../../ops/fields.ts";
import type { Parsed } from "../../ops/parse.ts";
import { postControl } from "../requests/controls.ts";
import type { Settings } from "../env-secrets/env.ts";
import { isThreadId, ThreadId } from "../primitives/ids.ts";
import { targeted, withOperation } from "../receipts/operation.ts";
import { Refusal } from "../primitives/result.ts";
import { readRecord, threadPath } from "../thread-store/store.ts";
import { controlHolder } from "../subagents/holder.ts";
import { readTurns } from "../thread-store/turns.ts";

const childOf = async (settings: Settings, parent: string, child: string): Promise<string> => {
  const record = isThreadId(child)
    ? await readRecord(threadPath(settings.stateDir, ThreadId(child)))
    : undefined;
  if (record?.subagent?.parent_thread !== parent)
    throw new Refusal("not_found", `Thread ${parent} has no subagent ${child}.`, {
      details: { reason: "entity_unknown" },
    });
  return record.subagent.native_id;
};

/** entity_cancel's input as its parser hands it over (`ops/fields.ts`). */
export type EntityParams = Parsed<Infer<typeof inputs.entity_cancel>>;

export type EntityCancelled = {
  readonly thread: ThreadId;
  readonly entity: "tool_call" | "terminal" | "subagent";
  readonly entity_id: string;
  readonly cancelled: true;
};

// One tool call or terminal of the running turn is stopped by its runner, which asks the agent
// (a cancel_entity control, controls.ts); the turn goes on. The agent decides what it offers: an
// entity it did not mark cancellable is refused by the runner, before anything is sent.
export const cancelEntity = (settings: Settings, params: EntityParams): Promise<EntityCancelled> =>
  withOperation(
    settings,
    {
      thread: {
        address: params.thread,
        ...(params.all_scope === undefined ? {} : { all_scope: params.all_scope }),
      },
    },
    async (located) => {
      const { record } = targeted(located);
      const dir = threadPath(settings.stateDir, record.thread);
      const turns = await readTurns(dir);
      const running = turns.live
        ? turns.states.find((state) => state.status === "running")
        : undefined;
      const holder =
        running &&
        (params.entity === "subagent"
          ? await controlHolder(settings.stateDir, record, running.request.turn_id)
          : { dir, turn: running.request.turn_id });
      if (holder === undefined)
        throw new Refusal("not_found", `Thread ${record.thread} has no running turn.`, {
          details: { reason: "no_running_turn" },
        });
      const { entity, entity_id } = params;
      // A subagent is named by its thread id; the runner knows it by the harness's own id.
      const native =
        entity === "subagent" ? await childOf(settings, record.thread, entity_id) : entity_id;
      const settled = await postControl(holder.dir, holder.turn, {
        kind: "cancel_entity",
        entity,
        entity_id: native,
      });
      if (!settled.ok)
        throw new Refusal(settled.code, settled.message, {
          details: {
            entity,
            entity_id,
            ...(settled.reason === undefined ? {} : { reason: settled.reason }),
          },
        });
      return { thread: record.thread, entity, entity_id, cancelled: true };
    },
  );
