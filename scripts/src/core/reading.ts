import { machineId, nodeId } from "./origin.ts";
import type { Settings } from "./env.ts";
import { Refusal } from "./result.ts";
import { threadPath } from "./store.ts";
import { waitForTurns } from "./turn-wait.ts";
import { locate } from "./target.ts";
import { DEFAULT_BYTES, MAX_BYTES, pageItems, readItems, type Item } from "./transcript.ts";
import { readTurns } from "./turns.ts";
import { threadView, turnView, type ThreadView, type TurnView } from "./views.ts";

const MAX_WAIT_MS = 600_000;

export type ReadParams = {
  readonly thread: string;
  /** From an earlier read's next_cursor: pages toward older items. */
  readonly cursor?: string;
  /** Byte budget of the returned items. Default 131072, at most 1048576. */
  readonly max_bytes?: number;
  /** Wait up to this long for the thread's turns to end, then read. At most 600000. */
  readonly wait_ms?: number;
  readonly all_scope?: boolean;
};

export type ReadResult = {
  readonly address: string;
  readonly thread: ThreadView;
  readonly items: readonly Item[];
  readonly truncated: boolean;
  readonly next_cursor?: string;
  /** The newest turn, with its response and structured output once it has ended. */
  readonly turn?: TurnView;
  readonly wait?: { readonly waited_ms: number; readonly ended: boolean };
};

const within = (value: number | undefined, name: string, max: number): number | undefined => {
  if (value === undefined) return undefined;
  if (Number.isInteger(value) && value >= 1 && value <= max) return value;
  throw new Refusal("invalid_arguments", `${name} must be an integer from 1 to ${max}.`);
};

export const readThread = async (settings: Settings, params: ReadParams): Promise<ReadResult> => {
  const max_bytes = within(params.max_bytes, "max_bytes", MAX_BYTES) ?? DEFAULT_BYTES;
  const wait_ms = within(params.wait_ms, "wait_ms", MAX_WAIT_MS);
  const { record } = await locate(settings, params.thread, params.all_scope);
  const dir = threadPath(settings.stateDir, record.thread);
  const wait = wait_ms === undefined ? undefined : await waitForTurns(settings, dir, wait_ms);
  const { states } = await readTurns(dir);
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
  };
};
