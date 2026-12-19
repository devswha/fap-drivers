import type { Settings } from "../core/env-secrets/env.ts";
import { now, asText } from "../core/disk/files.ts";
import { cached } from "../core/primitives/result.ts";
import type { RenameParams, SetModelParams, SetReasoningParams } from "../core/calls/manage.ts";
import { refreshPointer } from "./pointers.ts";
import { callPointer, toolWarning, type ToolsRoute } from "./tools-calls.ts";
import { toolViewOf, type ToolsUpdated } from "./tools-port.ts";

export const renameWithTools = async (
  settings: Settings,
  route: ToolsRoute,
  params: RenameParams,
): Promise<ToolsUpdated> => {
  const answer = await callPointer(settings, route, "thread_rename", {
    thread: route.thread,
    ...(params.name === undefined ? {} : { name: params.name }),
    ...(params.alias === undefined ? {} : { alias: params.alias }),
    ...(params.idempotency_key === undefined ? {} : { idempotency_key: params.idempotency_key }),
    ...(params.all_scope === undefined ? {} : { all_scope: params.all_scope }),
  });
  const renamed = {
    ...(params.name === undefined ? {} : { name: params.name }),
    ...(params.alias === undefined ? {} : { alias: params.alias }),
  };
  const { pointer } = route;
  const next = { ...pointer, ...renamed };
  const updated: ToolsUpdated = {
    ...toolWarning(answer),
    transport: "tools",
    device: route.device,
    thread: {
      ...toolViewOf(answer, {
        thread: route.thread,
        name: next.name ?? route.thread,
        device: route.device,
        ...(next.alias === undefined ? {} : { alias: next.alias }),
      }),
      thread: asText(answer["address"]) ?? `${route.device}/${route.thread}`,
    },
  };
  return pointer
    ? cached(updated, () =>
        refreshPointer(settings.stateDir, pointer, { ...renamed, last_seen: now() }),
      )
    : updated;
};

export const setModelWithTools = async (
  settings: Settings,
  route: ToolsRoute,
  params: SetModelParams,
): Promise<ToolsUpdated> => {
  const answer = await callPointer(settings, route, "thread_set_model", {
    thread: route.thread,
    model: params.model,
    ...(params.provider === undefined ? {} : { provider: params.provider }),
    ...(params.idempotency_key === undefined ? {} : { idempotency_key: params.idempotency_key }),
    ...(params.all_scope === undefined ? {} : { all_scope: params.all_scope }),
  });
  return {
    ...toolWarning(answer),
    transport: "tools",
    device: route.device,
    thread: {
      ...toolViewOf(answer, {
        thread: route.thread,
        name: route.pointer?.name ?? route.thread,
        device: route.device,
        ...(route.pointer?.alias === undefined ? {} : { alias: route.pointer.alias }),
      }),
      thread: asText(answer["address"]) ?? `${route.device}/${route.thread}`,
    },
  };
};

export const setReasoningWithTools = async (
  settings: Settings,
  route: ToolsRoute,
  params: SetReasoningParams,
): Promise<ToolsUpdated> => {
  const answer = await callPointer(settings, route, "thread_set_reasoning", {
    thread: route.thread,
    level: params.level,
    ...(params.scope === undefined ? {} : { scope: params.scope }),
    ...(params.idempotency_key === undefined ? {} : { idempotency_key: params.idempotency_key }),
    ...(params.all_scope === undefined ? {} : { all_scope: params.all_scope }),
  });
  return {
    ...toolWarning(answer),
    transport: "tools",
    device: route.device,
    thread: {
      ...toolViewOf(answer, {
        thread: route.thread,
        name: route.pointer?.name ?? route.thread,
        device: route.device,
        ...(route.pointer?.alias === undefined ? {} : { alias: route.pointer.alias }),
      }),
      thread: asText(answer["address"]) ?? `${route.device}/${route.thread}`,
    },
  };
};
