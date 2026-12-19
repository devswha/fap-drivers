import type { Infer } from "../../../vendor/surface/index.ts";
import { configProblem } from "../../wire/acp/config.ts";
import type { inputs } from "../../ops/fields.ts";
import type { Parsed } from "../../ops/parse.ts";
import type { Settings } from "../env-secrets/env.ts";
import { now, type Json } from "../disk/files.ts";
import type { ThreadId } from "../primitives/ids.ts";
import { targeted, withOperation } from "../receipts/operation.ts";
import { Refusal } from "../primitives/result.ts";
import { withRecord, saveRecord, threadPath, type ThreadRecord } from "../thread-store/store.ts";
import { requireOpen } from "../thread-store/target.ts";
import { entryReader } from "../events/transcript.ts";

// thread_config_get and thread_config_set: an agent's own config options, as its newest `config`
// event in the thread's log reported them (the generic ACP wire writes one when a session opens and
// whenever the agent changes one), with the values the caller set and the thread holds. A value
// set is checked against those options, stored, and applied from the next turn, as a model
// change is; the agent's own `config` event then carries the real state.

export type ConfigGetParams = Parsed<Infer<typeof inputs.thread_config_get>>;
export type ConfigSetParams = Parsed<Infer<typeof inputs.thread_config_set>>;

export type Configured = {
  readonly thread: ThreadId;
  /** The options as the agent last reported them, with the values it holds. */
  readonly options: readonly Json[];
  /**
   * The values the thread holds, by option id: each new agent process is handed them when its
   * session opens, whether or not the agent already reports holding them.
   */
  readonly held: Readonly<Record<string, string | boolean>>;
};

const reported = async (record: ThreadRecord, stateDir: string): Promise<readonly Json[]> => {
  const entries = await entryReader(threadPath(stateDir, record.thread))();
  const newest = entries.findLast((entry) => "v" in entry && entry.kind === "config");
  if (newest === undefined || !("options" in newest)) {
    throw new Refusal(
      "unsupported",
      `Thread ${record.thread}'s agent has reported no config options.`,
      {
        next_action:
          "Send a turn first: an agent with options reports them when its session opens.",
        details: { thread: record.thread, reason: "config_unknown" },
      },
    );
  }
  return newest.options;
};

// A value the agent refused stays held and is tried again with a notice until it is set anew.
const configured = (record: ThreadRecord, options: readonly Json[]): Configured => ({
  thread: record.thread,
  options,
  held: record.config ?? {},
});

const scope = (params: { readonly thread: string; readonly all_scope?: boolean }) => ({
  thread: {
    address: params.thread,
    ...(params.all_scope === undefined ? {} : { all_scope: params.all_scope }),
  },
});

export const getConfig = (settings: Settings, params: ConfigGetParams): Promise<Configured> =>
  withOperation(settings, scope(params), async (located) => {
    const { record } = targeted(located);
    return configured(record, await reported(record, settings.stateDir));
  });

const unknownOption = (config_id: string): Refusal =>
  new Refusal("invalid_arguments", `no option "${config_id}".`, {
    next_action: "Call thread_config_get for the options and the values each takes.",
    details: { config_id },
  });

export const setConfig = (settings: Settings, params: ConfigSetParams): Promise<Configured> =>
  withOperation(settings, scope(params), async (located) => {
    return withRecord(settings.stateDir, targeted(located).record.thread, async (current) => {
      const record = requireOpen(current);
      const options = await reported(record, settings.stateDir);
      if (params.value === null) {
        const held = record.config ?? {};
        if (!Object.hasOwn(held, params.config_id)) {
          if (!options.some((each) => each["id"] === params.config_id)) {
            throw unknownOption(params.config_id);
          }
          return configured(record, options);
        }
        const { [params.config_id]: _removed, ...remaining } = held;
        const { config: _old, ...rest } = record;
        const next: ThreadRecord = {
          ...rest,
          ...(Object.keys(remaining).length > 0 ? { config: remaining } : {}),
          updated_at: now(),
        };
        await saveRecord(settings.stateDir, next);
        return configured(next, options);
      }
      const problem = configProblem(options, params.config_id, params.value);
      if (problem !== undefined) {
        throw new Refusal("invalid_arguments", `${problem}.`, {
          next_action: "Call thread_config_get for the options and the values each takes.",
          details: { config_id: params.config_id },
        });
      }
      // Stored even when the agent reports holding it: an agent process started later, which may
      // open a fresh session, is handed only what the thread holds.
      const next: ThreadRecord = {
        ...record,
        config: { ...record.config, [params.config_id]: params.value },
        updated_at: now(),
      };
      await saveRecord(settings.stateDir, next);
      return configured(next, options);
    });
  });
