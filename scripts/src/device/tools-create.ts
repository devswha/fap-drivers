import { createdId, toolsOwner } from "./tools-owner.ts";
import { withCreateDispatch } from "./pointer-claims.ts";
import { deviceLease } from "./caller-writers.ts";
import { withOperation } from "../core/operation.ts";
import { resolve } from "node:path";
import { readCeilings, requirePresetCeiling } from "../core/access.ts";
import type { CreateInput } from "../core/create-params.ts";
import { defaultPreset } from "../driver/capabilities.ts";
import { driver as omoDriver } from "../drivers/omo.ts";
import type { Settings } from "../core/env.ts";
import { asText, isRecord, now, type Json } from "../core/files.ts";
import { recordAlias } from "../core/lineage.ts";
import { callerOrigin, machineId, nodeId, rooted } from "../core/origin.ts";
import { cached, recoveryAction, Refusal } from "../core/result.ts";
import { promptOf, requireContent } from "../core/content.ts";
import { createFingerprint, createAnswer, ownPointer, type Draft } from "./create-pointer.ts";
import { refreshPointer } from "./pointers.ts";
import { outcomeOf } from "./omo-outcome.ts";
import { refusalFromTool } from "./tools-answer.ts";
import { LOCAL } from "./reach.ts";
import { monitorFor } from "./tools-calls.ts";
import {
  deliveryOf,
  invokeTool,
  threadIdOf,
  toolViewOf,
  type ThreadTools,
  type ToolsCreated,
  type ToolsReceipt,
} from "./tools-port.ts";

// A first prompt omo answered with an error: what it says, and whether it may have run (its
// delivery is then uncertain, never retried).
const promptError = (answer: Json) => {
  const prompt = answer["prompt"];
  const error = isRecord(prompt) ? prompt["error"] : undefined;
  if (!isRecord(error)) return {};
  const code = asText(error["code"]) ?? "unknown";
  const message = asText(error["message"]) ?? code;
  // A first prompt that did not start was not delivered: its next action is to send it.
  const refusal = refusalFromTool("thread_send", { error });
  const failed =
    outcomeOf("create", refusal) === "opened" || outcomeOf("send", refusal) === "not_delivered";
  const delivery = failed ? "failed" : "uncertain";
  const next_action = recoveryAction(
    asText(error["next_action"]),
    failed ? refusal.body.details : { ...refusal.body.details, reason: "delivery_unknown" },
  );
  return {
    delivery,
    error: { code, message },
    ...(next_action === undefined ? {} : { next_action }),
  };
};

// A create omo answered `prompt_not_started` opened its thread: the answer of that create, its
// first prompt's error kept, as omo answers a first prompt that failed outright.
const openedBy = (error: Refusal): Json | undefined => {
  const { code, message, next_action, details } = error.body;
  const thread = asText(details?.["thread"]);
  if (outcomeOf("create", error) !== "opened" || thread === undefined) return undefined;
  const device = asText(details?.["device"]);
  const tool = asText(details?.["tool_code"]) ?? code;
  return {
    kind: "ok",
    thread: { thread, ...(device === undefined ? {} : { device }) },
    prompt: {
      error: { code: tool, message, ...(next_action === undefined ? {} : { next_action }) },
    },
  };
};

// omo's thread tools open nothing for a create with no name, alias or first message (prompt or
// content); it is refused here, before a pointer is written, as they would refuse it.
const checkNamed = (input: CreateInput, prompt: string | undefined): void => {
  if (input.name !== undefined || input.alias !== undefined || prompt !== undefined) return;
  throw new Refusal(
    "invalid_arguments",
    "An omo thread needs a name, an alias or a first message.",
    {
      next_action: "Pass name, alias, prompt or content to thread_create.",
    },
  );
};

/**
 * Creates an `omo` thread through the caller's thread tools, keeping only a write-ahead pointer
 * record in `remotes/` (kind `omo-threads`) so later calls forward straight to the tools.
 */
export const createWithTools = async (
  settings: Settings,
  tools: ThreadTools,
  input: CreateInput,
  device?: string,
): Promise<ToolsCreated> => {
  // One operation (operation.ts) over the caller's side, its draft pointer and any pointer the
  // key's create made: held from before the pointer is saved to the create's last write.
  return withOperation(settings, { caller: true }, () =>
    createOwned(settings, tools, input, device),
  );
};
const createOwned = async (
  settings: Settings,
  tools: ThreadTools,
  input: CreateInput,
  device?: string,
): Promise<ToolsCreated> => {
  if (input.fork_from !== undefined) {
    throw new Refusal("unsupported", "The omo harness does not support fork.", {
      next_action: "Create a fresh thread and hand it the context in the prompt.",
      details: { harness: "omo", reason: "fork_unsupported" },
    });
  }
  // omo keeps the thread, so no record here can hold its writes against a rival create.
  if (input.writes !== undefined) {
    throw new Refusal(
      "unsupported",
      "An omo thread made through thread tools cannot hold writes.",
      {
        next_action: "Leave writes out, or connect without tools so this machine keeps the thread.",
        details: { harness: "omo", reason: "writes_unsupported" },
      },
    );
  }
  // omo's thread tools take text: a block omo does not take is refused, and the rest is its text.
  const asked = promptOf("prompt", input.prompt, input.content);
  requireContent(omoDriver(), asked);
  const prompt = asked?.message;
  checkNamed(input, prompt);
  // This host dispatched the create, so its preset ceiling binds the thread the tools start: a
  // named preset above it is refused, and a create that names none is handed omo's default under
  // it rather than left to omo's own, which knows nothing of the ceiling.
  const ceilings = await readCeilings(settings);
  const preset =
    input.permission_preset ?? defaultPreset(omoDriver().capabilities, ceilings.preset_ceiling);
  requirePresetCeiling(ceilings, { preset, extra_args: input.extra_args });
  const permission_preset =
    input.permission_preset ?? (ceilings.preset_ceiling === "full-access" ? undefined : preset);
  const targetDevice = device ?? LOCAL;
  const key = input.idempotency_key ?? Bun.randomUUIDv7();
  // The create owns its pointer (caller-writers.ts) from before the pointer is saved to its last
  // write: no reader sees the thread idle while its pointer or alias is unwritten.
  const draft: Draft = {
    id: Bun.randomUUIDv7(),
    kind: "omo-threads",
    device: targetDevice,
    harness: "omo",
    name: input.name ?? `omo-${key.slice(-8)}`,
    idempotency_key: key,
    state: "pending",
    last_seen: null,
    origin: input.origin ?? (await callerOrigin(settings, { via: "tools" })),
    created_at: now(),
    fingerprint: createFingerprint(input, {
      kind: "omo-threads",
      harness: "omo",
      device: targetDevice,
    }),
    ...(input.alias === undefined ? {} : { alias: input.alias }),
  };
  return withCreateDispatch(settings, draft, async () => {
    const owner = await ownPointer(settings, draft, input);
    const finish = async (): Promise<ToolsCreated> => {
      const { pointer } = owner;
      const cwd =
        input.cwd === undefined
          ? undefined
          : device === undefined
            ? resolve(settings.workspace, input.cwd)
            : input.cwd;
      const args: Readonly<Record<string, unknown>> = {
        ...(device === undefined ? {} : { device: pointer.device }),
        ...(input.name === undefined ? {} : { name: input.name }),
        ...(input.alias === undefined ? {} : { alias: input.alias }),
        ...(cwd === undefined ? {} : { cwd }),
        ...(input.model === undefined ? {} : { model: input.model }),
        ...(input.reasoning === undefined ? {} : { reasoning: input.reasoning }),
        ...(permission_preset === undefined ? {} : { permission_preset }),
        ...(input.skills === undefined ? {} : { skills: input.skills }),
        ...(prompt === undefined ? {} : { prompt }),
        idempotency_key: key,
      };
      const answer = await createAnswer(settings, owner, false, async () => {
        const result = await invokeTool(tools, "thread_create", args).catch((error: unknown) => {
          if (error instanceof Refusal) {
            const opened = openedBy(error);
            if (opened) return opened;
          }
          throw error;
        });
        createdId(threadIdOf(result), pointer);
        const reported = isRecord(result["thread"])
          ? asText(result["thread"]["device"])
          : undefined;
        const receiver = await toolsOwner(
          settings,
          pointer.device,
          reported ?? asText(result["device"]),
        );
        return { ...result, device: receiver };
      });
      const threadId = createdId(threadIdOf(answer), pointer);
      const view = toolViewOf(answer, {
        thread: threadId,
        name: input.name ?? `omo-${key.slice(-8)}`,
        device: asText(answer["device"]) ?? targetDevice,
        ...(input.alias === undefined ? {} : { alias: input.alias }),
      });
      const receiver =
        pointer.receiver ??
        (await toolsOwner(settings, pointer.device, asText(answer["device"]) ?? view.device));
      const machine = targetDevice === LOCAL ? machineId(settings.env) : targetDevice;
      const node = nodeId(machine, threadId);
      const model = view.model ?? input.model;
      const where = view.cwd ?? cwd;
      const origin = pointer.origin === undefined ? undefined : rooted(pointer.origin, node);
      // The thread's id is its omo session id: a child created inside that session names it.
      const persist = async () => {
        // Onto the record as it is now: a close that removed it while this create ran keeps it removed.
        await refreshPointer(
          settings.stateDir,
          pointer,
          {
            ...(origin === undefined ? {} : { origin }),
            ...(model === undefined ? {} : { model }),
            ...(where === undefined ? {} : { cwd: where }),
            thread: threadId,
            receiver,
            state: "open",
            last_seen: now(),
          },
          input.name ?? view.name,
        );
        if (origin !== undefined) await recordAlias(settings.stateDir, threadId, { node, origin });
      };
      const monitor = monitorFor(`${receiver}/${threadId}`);
      const receipt: ToolsReceipt | undefined =
        prompt === undefined && answer["prompt"] === undefined
          ? undefined
          : {
              transport: "tools",
              thread: threadId,
              device: receiver,
              monitor,
              address: monitor.target,
              ...deliveryOf(answer),
              ...promptError(answer),
            };
      return cached<ToolsCreated>(
        {
          ...(typeof answer["warning"] === "string" && { warning: answer["warning"] }),
          transport: "tools",
          device: receiver,
          pointer: pointer.id,
          idempotency_key: key,
          thread: { ...view, device: receiver },
          monitor,
          ...(receipt === undefined ? {} : { prompt: receipt }),
        },
        () => deviceLease(settings, targetDevice, persist),
      );
    };
    return owner.pointer.id === draft.id
      ? finish()
      : withOperation(settings, { pointers: [owner.pointer.id] }, finish);
  });
};
