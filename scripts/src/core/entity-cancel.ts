import type { Infer } from "../../vendor/surface/index.ts";
import type { inputs } from "../ops/fields.ts";
import type { Parsed } from "../ops/parse.ts";
import { postControl } from "./controls.ts";
import type { Settings } from "./env.ts";
import type { ThreadId } from "./ids.ts";
import { targeted, withOperation } from "./operation.ts";
import { Refusal } from "./result.ts";
import { threadPath } from "./store.ts";
import { readTurns } from "./turns.ts";

/** entity_cancel's input as its parser hands it over (`ops/fields.ts`). */
export type EntityParams = Parsed<Infer<typeof inputs.entity_cancel>>;

export type EntityCancelled = {
  readonly thread: ThreadId;
  readonly entity: "tool_call" | "terminal";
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
      if (running === undefined)
        throw new Refusal("not_found", `Thread ${record.thread} has no running turn.`, {
          details: { reason: "no_running_turn" },
        });
      const { entity, entity_id } = params;
      const settled = await postControl(dir, running.request.turn_id, {
        kind: "cancel_entity",
        entity,
        entity_id,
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
