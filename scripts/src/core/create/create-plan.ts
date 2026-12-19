import { relayTarget } from "../../device/machines.ts";
import { statSync } from "node:fs";
import { resolve } from "node:path";
import { defaultPreset, requireCapability, type Preset } from "../../driver-kit/capabilities.ts";
import type { Driver } from "../../driver-kit/contract.ts";
import { requirePresetCeiling, type HostCeilings } from "../env-secrets/access.ts";
import type { CreateInput } from "./create-params.ts";
import { checkModel } from "../drivers/drivers.ts";
import { hostOf, locateBinary, type Settings } from "../env-secrets/env.ts";
import { assertNever, Refusal } from "../primitives/result.ts";
import { promptOf, requireContent, type Prompt } from "../content/content.ts";
import { requireStrictSchema } from "../content/strict-schema.ts";

/** Where a create runs: here (a relay harness with the device it is to reach) or on a machine. */
export type DeviceRoute =
  | { readonly kind: "here"; readonly device?: string }
  | { readonly kind: "device"; readonly device: string };

// The route is a property of the harness. A `relay` harness reaches its device itself, so the
// thread stays here and the device goes to its prepare; a `local` harness is a process on the
// device, created there through the reach.
export const routeDevice = (driver: Driver, device: string | undefined): DeviceRoute => {
  if (device === undefined) return { kind: "here" };
  const { placement } = driver.capabilities;
  switch (placement) {
    case "relay":
      return { kind: "here", device };
    case "local":
      return { kind: "device", device };
    default:
      return assertNever(placement);
  }
};

/** The driver a create runs, and the device a `relay` one was asked to reach. */
export type Placed = { readonly driver: Driver; readonly device: string | undefined };

export type Plan = {
  readonly prompt: Prompt | undefined;
  readonly preset: Preset;
  readonly cwd: string;
  readonly model: string;
  readonly add_dirs: readonly string[];
  readonly binary: string | undefined;
  /** What the driver's prepare resolved the device to, else the device it was asked to reach. */
  readonly device: string | undefined;
};

const noModel = (driver: Driver): Refusal =>
  new Refusal("invalid_arguments", `The ${driver.id} harness has no default model.`, {
    next_action: "Pass model.",
  });

const isFolder = (path: string): boolean =>
  statSync(path, { throwIfNoEntry: false })?.isDirectory() === true;

/** Everything that can refuse, run before the thread folder exists. */
export const plan = async (
  settings: Settings,
  input: CreateInput,
  { driver, device }: Placed,
  ceilings: HostCeilings,
): Promise<Plan> => {
  const prompt = promptOf("prompt", input.prompt, input.content, input.attachments);
  requireContent(driver, prompt);
  const preset =
    input.permission_preset ?? defaultPreset(driver.capabilities, ceilings.preset_ceiling);
  // A default with no listed preset under the ceiling is the first listed one: refused here.
  requirePresetCeiling(ceilings, { preset });
  requireCapability(driver, { kind: "preset", preset });
  if (input.reasoning !== undefined) {
    requireCapability(driver, { kind: "reasoning", level: input.reasoning });
  }
  requireStrictSchema(driver, input.json_schema);
  if (input.skills !== undefined && prompt === undefined) {
    throw new Refusal(
      "invalid_arguments",
      "skills applies to the first turn, so it needs prompt or content.",
    );
  }
  const cwd = resolve(settings.workspace, input.cwd ?? ".");
  const add_dirs = (input.add_dirs ?? []).map((extra) => resolve(cwd, extra));
  // A driver whose default lives in the harness's own settings reads it in its prepare.
  const asked = input.model ?? driver.default_model;
  if (asked === undefined && driver.prepare === undefined) throw noModel(driver);
  const binary = locateBinary(settings, driver);
  const machine = settings.createPlace?.machine;
  const relay_device =
    driver.id === "omo" && machine?.relayRead
      ? { id: relayTarget(machine), online: machine.relayOnline, self: machine.kind === "here" }
      : undefined;
  const prepared = await driver.prepare?.(
    {
      cwd,
      ...(relay_device && { relay_device }),
      preset,
      add_dirs,
      extra_args: input.extra_args ?? [],
      ...(asked === undefined ? {} : { model: asked }),
      ...(input.reasoning === undefined ? {} : { reasoning: input.reasoning }),
      ...(device === undefined ? {} : { device }),
      ...(binary === undefined ? {} : { binary }),
    },
    hostOf(settings),
  );
  if ((prepared?.cwd_local ?? true) && !isFolder(cwd)) {
    throw new Refusal("invalid_arguments", `cwd ${cwd} is not a folder on this machine.`);
  }
  const wanted = asked ?? prepared?.model;
  if (wanted === undefined) throw noModel(driver);
  const model = await checkModel(settings, driver, wanted);
  return { prompt, preset, cwd, add_dirs, model, binary, device: prepared?.device ?? device };
};
