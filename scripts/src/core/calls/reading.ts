import type { Infer } from "../../../vendor/surface/index.ts";
import type { inputs } from "../../ops/fields.ts";
import type { Parsed } from "../../ops/parse.ts";
import { machineId, nodeId } from "../thread-store/origin.ts";
import type { Settings } from "../env-secrets/env.ts";
import { heldRequests, readRequests, type PendingRequest } from "../requests/request-log.ts";
import { threadPath } from "../thread-store/store.ts";
import { waitForTurns } from "./turn-wait.ts";
import { locate } from "../thread-store/target.ts";
import { DEFAULT_BYTES, pageItems, readItems, type Item } from "../events/transcript.ts";
import { readTurns } from "../thread-store/turns.ts";
import { threadView, turnView, type ThreadView, type TurnView } from "../views/views.ts";

/** thread_read's input as its parser hands it over (`ops/fields.ts`). */
export type ReadParams = Parsed<Infer<typeof inputs.thread_read>>;

export type ReadResult = {
  readonly address: string;
  readonly thread: ThreadView;
  readonly items: readonly Item[];
  readonly truncated: boolean;
  readonly next_cursor?: string;
  /** The newest turn, with its response and structured output once it has ended. */
  readonly turn?: TurnView;
  readonly wait?: { readonly waited_ms: number; readonly ended: boolean };
  /** The requests the harness waits on, which request_answer answers. */
  readonly requests: readonly PendingRequest[];
};

export const readThread = async (settings: Settings, params: ReadParams): Promise<ReadResult> => {
  // Bounds are the parser's (ops/fields.ts): what arrives here is already in range.
  const max_bytes = params.max_bytes ?? DEFAULT_BYTES;
  const { wait_ms } = params;
  const { record } = await locate(settings, params.thread, params.all_scope);
  const dir = threadPath(settings.stateDir, record.thread);
  const wait = wait_ms === undefined ? undefined : await waitForTurns(settings, dir, wait_ms);
  const turns = await readTurns(dir);
  const { states } = turns;
  const page = pageItems(await readItems(dir, states), {
    max_bytes,
    ...(params.cursor === undefined ? {} : { cursor: params.cursor }),
  });
  const last = states.at(-1);
  return {
    address: nodeId(machineId(settings.env), record.thread),
    thread: await threadView(settings.stateDir, record),
    ...page,
    ...(last === undefined ? {} : { turn: turnView(dir, last) }),
    ...(wait === undefined ? {} : { wait }),
    requests: await heldRequests(dir, await readRequests(dir), turns),
  };
};
