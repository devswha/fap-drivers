import { loadRegistry } from "../core/drivers/drivers.ts";
import type { Settings } from "../core/env-secrets/env.ts";
import { asText, asTexts, isRecord } from "../core/disk/files.ts";
import { listModels, type Models, type ModelsParams } from "../core/calls/manage.ts";
import { LEVELS } from "../driver-kit/capabilities.ts";
import type { Model } from "../driver-kit/contract.ts";
import { LOCAL } from "./reach.ts";
import { answered, linkTo } from "../link/link.ts";
import { unavailable } from "./remote.ts";

const modelOf = (value: unknown): Model | undefined => {
  const id = isRecord(value) ? asText(value["id"]) : undefined;
  if (!isRecord(value) || id === undefined) return undefined;
  const label = asText(value["label"]);
  const reasoning = asTexts(value["reasoning"]).flatMap(
    (level) => LEVELS.find((known) => known === level) ?? [],
  );
  return {
    id,
    ...(label === undefined ? {} : { label }),
    ...(value["reasoning"] === undefined ? {} : { reasoning }),
  };
};

/**
 * The models a harness runs on `device`. A process harness is asked on that machine; a `relay`
 * harness is run by this one wherever the device is, so this machine answers for it.
 */
export const listModelsOn = async (
  settings: Settings,
  device: string,
  params: ModelsParams,
): Promise<Models> => {
  if (device === LOCAL) return listModels(settings, params);
  const { drivers } = await loadRegistry(settings);
  const own = drivers.find(({ pin }) => pin.id === params.harness);
  if (own?.driver.capabilities.placement === "relay") return listModels(settings, params);
  const answer = answered(await linkTo(settings, device).call("models", params));
  const harness = asText(answer["harness"]);
  const listed: unknown = answer["models"];
  if (harness === undefined || !Array.isArray(listed)) {
    throw unavailable(device, `answer is not a model list: ${JSON.stringify(answer)}`);
  }
  const fallback = asText(answer["default"]);
  return {
    harness,
    models: listed.flatMap((model: unknown) => modelOf(model) ?? []),
    ...(fallback === undefined ? {} : { default: fallback }),
  };
};
