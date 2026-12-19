import { presetCeilingRefusal, readCeilings } from "../env-secrets/access.ts";
import { resolveSettings } from "../env-secrets/env.ts";
import { settleSteers } from "./inbox.ts";
import { type ThreadRecord } from "../thread-store/store.ts";
import { readTurns, type TurnRequest } from "../thread-store/turns.ts";

export const nextQueued = async (
  threadDir: string,
  model: string,
): Promise<TurnRequest | undefined> => {
  await settleSteers(threadDir, model);
  return (await readTurns(threadDir)).states.find((state) => state.status === "queued")?.request;
};

// A turn queued before the host's preset ceiling was lowered under its thread is refused as a send
// would be now: the ceilings are read afresh at every dequeue. A turn already running goes on.
export const ceilingRefusal = async (
  record: ThreadRecord,
  request: TurnRequest,
): Promise<string | undefined> => {
  const refusal = presetCeilingRefusal(await readCeilings(resolveSettings()), {
    preset: record.permission_preset,
    extra_args: record.extra_args,
    checks: record.checks,
    env: Object.keys(request.env?.hashes ?? {}),
  });
  return refusal === undefined ? undefined : `${refusal.body.code}: ${refusal.message}`;
};
