import { LEVELS, type Level } from "../../driver-kit/capabilities.ts";
import type { Selection } from "./answers.ts";
import { describe, findModel, holds, selectionOf, T3_DEFAULT } from "./catalog.ts";
import { configure, configured } from "./client.ts";
import { ToolFailed, type Session } from "./mcp.ts";

// The model selection a turn runs with, and setting it on a T3 thread. T3 answers a configure
// with a sequence number whatever it made of the selection (measured: options sent as an object
// were dropped and the thread fell back to another provider), so every write is read back, and a
// thread that does not hold what was asked fails the turn by name instead of running elsewhere.

export const NOT_APPLIED = "selection_not_applied";

// A model T3 does not list keeps the thread's reasoning option, set to the level asked for.
const carriedLevel = (current: Selection, level: Level | undefined): Pick<Selection, "options"> => {
  if (level === undefined) return current.options === undefined ? {} : { options: current.options };
  const options = current.options ?? [];
  const leveled = options.find((option) =>
    [...LEVELS, "none"].some((each) => each === option.value),
  );
  if (leveled === undefined) return {};
  return {
    options: options.map((option) =>
      option === leveled ? { id: option.id, value: level } : option,
    ),
  };
};

/**
 * The selection `model` and `level` ask for, on the thread's provider for a name T3 does not list;
 * none for T3's own default, which a launch leaves to T3 and a later turn leaves as the thread holds.
 */
export const wanted = async (
  session: Session,
  input: { readonly model: string; readonly reasoning?: Level; readonly threadId?: string },
): Promise<Selection | undefined> => {
  if (input.model === T3_DEFAULT) {
    if (input.reasoning === undefined || input.threadId === undefined) return undefined;
    const current = (await configured(session, input.threadId)).modelSelection;
    const catalog = await findModel(session, `${current.instanceId}/${current.model}`);
    if (!Array.isArray(catalog)) return selectionOf(catalog, input.reasoning);
    return {
      instanceId: current.instanceId,
      model: current.model,
      ...carriedLevel(current, input.reasoning),
    };
  }
  const found = await findModel(session, input.model);
  if (!Array.isArray(found)) return selectionOf(found, input.reasoning);
  if (input.threadId === undefined || input.model.includes("/")) {
    throw new ToolFailed(
      "t3_thread_launch",
      "model_unavailable",
      `T3 Code lists no model "${input.model}"`,
    );
  }
  const current = (await configured(session, input.threadId)).modelSelection;
  return {
    instanceId: current.instanceId,
    model: input.model,
    ...carriedLevel(current, input.reasoning),
  };
};

/** Throws when the thread does not hold `asked`, naming what it holds instead. */
export const requireHeld = async (
  session: Session,
  threadId: string,
  asked: Selection,
  tool: string,
): Promise<void> => {
  const held = (await configured(session, threadId)).modelSelection;
  if (holds(held, asked)) return;
  throw new ToolFailed(
    tool,
    NOT_APPLIED,
    `T3 Code holds ${describe(held)} after it was asked for ${describe(asked)}`,
  );
};

/** Sets `asked` on the thread unless it holds it already, and checks that it took. */
export const applySelection = async (
  session: Session,
  threadId: string,
  asked: Selection,
): Promise<void> => {
  if (holds((await configured(session, threadId)).modelSelection, asked)) return;
  await configure(session, threadId, asked);
  await requireHeld(session, threadId, asked, "t3_thread_configure");
};
