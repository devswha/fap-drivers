import { ownerAddress } from "./target.ts";
import { requireCapability, type Level } from "../driver/capabilities.ts";
import type { Driver, Model, Reconfigure } from "../driver/contract.ts";
import { checkModel, findDriver, hookContext, modelSurface, threadDriver } from "./drivers.ts";
import { hookOutcome } from "./handed.ts";
import { handedHost, harnessBinary, hostOf, type Settings } from "./env.ts";
import { asText, now } from "./files.ts";
import { checkPublication } from "./publication.ts";
import { cached, cachedRefusal, receiptFrom, Refusal } from "./result.ts";
import {
  addressedCall,
  claimKey,
  releaseKey,
  remember,
  recordedKey,
  rememberRefusal,
} from "./idempotency.ts";
import { targeted, withOperation } from "./operation.ts";
import { firstView } from "./view-codec.ts";
import { loadRecords, readSession, saveRecord, threadPath, type ThreadRecord } from "./store.ts";
import { checkNames, locate, requireOpen, type Located } from "./target.ts";
import { threadView, type ThreadStatus, type ThreadView } from "./views.ts";

type Address = {
  readonly thread: string;
  readonly all_scope?: boolean;
  readonly idempotency_key?: string;
};

export type ListParams = {
  /** Default: running and idle, which leaves out archived threads. */
  readonly state?: readonly ThreadStatus[];
  /** List threads of every workspace on this machine, not only the caller's. */
  readonly all_scope?: boolean;
};

export type RenameParams = Address & { readonly name?: string; readonly alias?: string };
/** `provider` joins the model as `provider/model`. */
export type SetModelParams = Address & { readonly model: string; readonly provider?: string };
/** Only `scope: "session"` is honored: a harness applies a level to its whole session. */
export type SetReasoningParams = Address & {
  readonly level: Level;
  readonly scope?: "session" | "turn";
};
export type ModelsParams = { readonly harness: string; readonly refresh?: boolean };

export type Listed = {
  readonly threads: readonly ThreadView[];
  readonly scope: "workspace" | "all";
};

export type Updated = { readonly thread: ThreadView };

export type Models = {
  readonly harness: string;
  readonly default?: string;
  readonly models: readonly Model[];
};

export const listThreads = async (settings: Settings, params: ListParams): Promise<Listed> => {
  const everywhere = params.all_scope === true;
  const records = (await loadRecords(settings.stateDir)).filter(
    (record) => everywhere || record.workspace === settings.workspace,
  );
  const wanted = params.state ?? ["running", "idle"];
  const views = await Promise.all(records.map((record) => threadView(settings.stateDir, record)));
  return {
    threads: views.filter((view) => wanted.includes(view.status)),
    scope: everywhere ? "all" : "workspace",
  };
};

const update = async (
  settings: Settings,
  record: ThreadRecord,
  apply?: () => Promise<boolean>,
): Promise<Updated> => {
  const next = { ...record, updated_at: now() };
  const updated = { thread: await threadView(settings.stateDir, next) };
  if (await apply?.()) return cached(updated, () => saveRecord(settings.stateDir, next));
  await saveRecord(settings.stateDir, next);
  return updated;
};

// A keyed update is one operation (operation.ts) over its key and its thread, from its claim to its
// key's entry, written before the operation lets go: idle is never answered while that entry still
// says pending, and a refusal withdraws the key inside it. A key already used names its thread by
// id, so a replay answers for it whatever the address names by now.
const keyedUpdate = async (
  settings: Settings,
  op: string,
  params: Address,
  work: (located: Located) => Promise<Updated>,
) => {
  const call = addressedCall(op, params);
  const owner = async () =>
    call === undefined ? undefined : (await recordedKey(settings.stateDir, call))?.thread;
  const thread = {
    address: params.thread,
    owner,
    ...(params.all_scope === undefined ? {} : { all_scope: params.all_scope }),
  };
  return withOperation(settings, { keys: [call], thread }, async (located) => {
    if (call === undefined) return work(targeted(located));
    const claim = await claimKey(settings.stateDir, call);
    if (claim.kind === "made") {
      // The caller's scope applies to the key's original thread too, however it became known.
      await locate(
        settings,
        ownerAddress(params.thread, claim.made.thread, settings),
        params.all_scope,
      );
      if (!claim.made.first)
        throw new Refusal("idempotency_conflict", "The original update receipt is missing.");
      return receiptFrom(undefined, asText(claim.made.first["warning"]), {
        first: { thread: firstView(claim.made.first) },
      });
    }
    try {
      const first = await work(targeted(located));
      return await cached(first, () =>
        remember(settings.stateDir, call, { thread: first.thread.thread, first }),
      );
    } catch (error) {
      if (error instanceof Refusal && error.body.details?.["reason"] === "delivery_unknown")
        throw await cachedRefusal(error, () => rememberRefusal(settings.stateDir, call, error));
      await releaseKey(settings.stateDir, call);
      throw error;
    }
  });
};

export const renameThread = async (settings: Settings, params: RenameParams) => {
  const { name, alias } = params;
  if (name === undefined && alias === undefined) {
    throw new Refusal("invalid_arguments", "Pass name, alias or both.");
  }
  return keyedUpdate(settings, "thread_rename", params, ({ record, others }) => {
    const naming = {
      ...(name === undefined ? {} : { name }),
      ...(alias === undefined ? {} : { alias }),
    };
    checkNames(others, naming);
    return update(settings, { ...requireOpen(record), ...naming });
  });
};

// A live session hears about the change before it is stored; a refusal leaves both as they were.
// A live_reconfigure surface is only told through the record: its runner applies the stored
// model and level to the conversation it holds at the start of the next turn.
const reconfigure = async (
  settings: Settings,
  record: ThreadRecord,
  driver: Driver,
  change: Reconfigure,
): Promise<boolean> => {
  checkPublication(change);
  const apply = driver.reconfigure;
  if (apply === undefined || driver.capabilities.live_reconfigure === true) return false;
  if ((await readSession(threadPath(settings.stateDir, record.thread))) === undefined) return false;
  const context = await hookContext(settings, record, driver);
  const outcome = await hookOutcome(
    settings,
    () => apply(context, change, handedHost(settings)),
    () => true,
  );
  if (outcome.ok) return true;
  // Read and masked before a key keeps it: an Error is told as a refusal of this change.
  if (outcome.kind !== "error") throw outcome.error;
  throw new Refusal("unsupported", outcome.error.message, {
    details: { harness: driver.id, change },
  });
};

export const setModel = (settings: Settings, params: SetModelParams) =>
  keyedUpdate(settings, "thread_set_model", params, async ({ record }) => {
    const open = requireOpen(record);
    const driver = await threadDriver(open);
    const named =
      params.provider === undefined ? params.model : `${params.provider}/${params.model}`;
    const model = await checkModel(settings, driver, named);
    return update(settings, { ...open, model }, () =>
      reconfigure(settings, open, driver, { kind: "model", model }),
    );
  });

export const setReasoning = async (settings: Settings, params: SetReasoningParams) => {
  const thread = {
    address: params.thread,
    ...(params.all_scope === undefined ? {} : { all_scope: params.all_scope }),
  };
  return withOperation(settings, { thread }, async (located) => {
    const { record } = targeted(located);
    const open = requireOpen(record);
    if (params.scope === "turn") {
      throw new Refusal("unsupported", "A reasoning level applies to the whole session.", {
        next_action: 'Pass scope "session" or leave scope out.',
        details: { reason: "turn_scope_unsupported" },
      });
    }
    const driver = await threadDriver(open);
    requireCapability(driver, { kind: "reasoning", level: params.level });
    return update(settings, { ...open, reasoning: params.level }, () =>
      reconfigure(settings, open, driver, {
        kind: "reasoning",
        level: params.level,
      }),
    );
  });
};

// Nothing is cached, so every call already reads the harness's current list; `refresh` is
// accepted for the thread tools' shape.
export const listModels = async (settings: Settings, params: ModelsParams): Promise<Models> => {
  const { driver } = await findDriver(settings, params.harness);
  const source = await modelSurface(settings, driver);
  if ("reasons" in source) {
    // A driver without surfaces answers as it always did: a missing binary is its own refusal.
    if (driver.surfaces === undefined && driver.models !== undefined)
      harnessBinary(settings, driver);
    throw new Refusal(
      "unsupported",
      `No surface of the ${driver.id} harness can list models here.`,
      {
        next_action: "Pass the model name the harness itself accepts.",
        details: { harness: driver.id, reason: "models_unlisted", surfaces: source.reasons },
      },
    );
  }
  const list = source.driver.models;
  if (list === undefined) throw new TypeError(`the ${driver.id} surface lost its models function`);
  return {
    harness: driver.id,
    models: await list(hostOf(settings), source.binary),
    ...(driver.default_model === undefined ? {} : { default: driver.default_model }),
  };
};
