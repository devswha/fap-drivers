import type { Infer } from "../../../vendor/surface/index.ts";
import type { inputs } from "../../ops/fields.ts";
import type { Parsed } from "../../ops/parse.ts";
import { implicitDefault } from "../../driver-kit/surfaces.ts";
import { requireCapability } from "../../driver-kit/capabilities.ts";
import type { Driver, Model, Reconfigure } from "../../driver-kit/contract.ts";
import {
  checkModel,
  findDriver,
  hookContext,
  modelSurface,
  threadDriver,
} from "../drivers/drivers.ts";
import { hookOutcome } from "./handed.ts";
import { handedHost, harnessBinary, type Settings } from "../env-secrets/env.ts";
import { now } from "../disk/files.ts";
import { checkPublication } from "../redaction/publication.ts";
import { cached, Refusal } from "../primitives/result.ts";
import { keyedCall, replayed } from "../receipts/keyed.ts";
import { firstView } from "../views/view-codec.ts";
import {
  loadRecords,
  readSession,
  withRecord,
  saveRecord,
  threadPath,
  type ThreadRecord,
} from "../thread-store/store.ts";
import { checkNames, requireOpen, type Located } from "../thread-store/target.ts";
import { liveThreadView } from "./reading.ts";
import { threadView, type ThreadView } from "../views/views.ts";

type Address = {
  readonly thread: string;
  readonly all_scope?: boolean;
  readonly idempotency_key?: string;
};

// Each call's input as its parser hands it over (`ops/fields.ts`).
export type ListParams = Parsed<Infer<typeof inputs.thread_list>>;
export type RenameParams = Parsed<Infer<typeof inputs.thread_rename>>;
export type SetModelParams = Parsed<Infer<typeof inputs.thread_set_model>>;
export type SetReasoningParams = Parsed<Infer<typeof inputs.thread_set_reasoning>>;
export type ModelsParams = Parsed<Infer<typeof inputs.models>>;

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
  const views = await Promise.all(records.map((record) => liveThreadView(settings, record)));
  return {
    threads: views.filter((view) => wanted.includes(view.status)),
    scope: everywhere ? "all" : "workspace",
  };
};

const update = async (
  settings: Settings,
  record: ThreadRecord,
  change: Partial<Pick<ThreadRecord, "model" | "reasoning" | "name" | "renamed" | "alias">>,
  apply?: () => Promise<boolean>,
): Promise<Updated> => {
  const applied = await apply?.();
  return withRecord(settings.stateDir, record.thread, async (current) => {
    const next = { ...requireOpen(current), ...change, updated_at: now() };
    const updated = { thread: await threadView(settings.stateDir, next) };
    if (applied) return cached(updated, () => saveRecord(settings.stateDir, next));
    await saveRecord(settings.stateDir, next);
    return updated;
  });
};

// A keyed update answers its first view again (keyed.ts).
const keyedUpdate = (
  settings: Settings,
  op: string,
  params: Address,
  work: (located: Located) => Promise<Updated>,
) =>
  keyedCall(settings, op, params, work, {
    thread: (first) => first.thread.thread,
    replay: (stored) => replayed({ thread: firstView(stored) }, stored["warning"]),
  });

export const renameThread = async (settings: Settings, params: RenameParams) => {
  const { name, alias } = params;
  if (name === undefined && alias === undefined) {
    throw new Refusal("invalid_arguments", "Pass name, alias or both.");
  }
  return keyedUpdate(settings, "thread_rename", params, ({ record, others }) => {
    const naming = {
      ...(name === undefined ? {} : { name, renamed: true as const }),
      ...(alias === undefined ? {} : { alias }),
    };
    checkNames(others, naming);
    return update(settings, record, naming);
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
    return update(settings, open, { model }, () =>
      reconfigure(settings, open, driver, { kind: "model", model }),
    );
  });

export const setReasoning = (settings: Settings, params: SetReasoningParams) =>
  keyedUpdate(settings, "thread_set_reasoning", params, async ({ record }) => {
    const open = requireOpen(record);
    if (params.scope === "turn") {
      throw new Refusal("unsupported", "A reasoning level applies to the whole session.", {
        next_action: 'Pass scope "session" or leave scope out.',
        details: { reason: "turn_scope_unsupported" },
      });
    }
    const driver = await threadDriver(open);
    requireCapability(driver, { kind: "reasoning", level: params.level });
    return update(settings, open, { reasoning: params.level }, () =>
      reconfigure(settings, open, driver, {
        kind: "reasoning",
        level: params.level,
      }),
    );
  });

// Nothing is cached, so every call already reads the harness's current list; `refresh` is
// accepted for the thread tools' shape.
export const listModels = async (settings: Settings, params: ModelsParams): Promise<Models> => {
  const { driver } = await findDriver(settings, params.harness);
  const source = await modelSurface(settings, driver);
  if ("reasons" in source) {
    // A driver without surfaces answers as it always did: a missing binary is its own refusal.
    if (implicitDefault(driver) && driver.models !== undefined) harnessBinary(settings, driver);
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
    models: await list(source.host, source.binary),
    ...(driver.default_model === undefined ? {} : { default: driver.default_model }),
  };
};
