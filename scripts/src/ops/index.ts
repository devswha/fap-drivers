import type { Json } from "../core/disk/files.ts";
import { receiptFrom, type Result } from "../core/primitives/result.ts";
import { catalogOps } from "./catalog.ts";
import type { Context } from "./define.ts";
import { fleetOps } from "./fleet.ts";
import { entityOps } from "./entity.ts";
import { installOps } from "./install.ts";
import { accountOps } from "./account.ts";
import { configOps } from "./config.ts";
import { laneOps } from "./lane.ts";
import { requestOps } from "./requests.ts";
import { threadOps } from "./thread.ts";

export const ops = {
  ...threadOps(),
  ...requestOps(),
  ...configOps(),
  ...accountOps(),
  ...catalogOps(),
  ...fleetOps(),
  ...installOps(),
  ...entityOps(),
  ...laneOps(),
} as const;

export const op_list = () => Object.values(ops);
const named = new Map<string, (typeof ops)[keyof typeof ops]>(op_list().map((op) => [op.name, op]));
export const opOf = (name: string) => named.get(name);
export const unknownCall = (name: string) =>
  receiptFrom({
    error: { code: "invalid_arguments", message: `Unknown call "${name}".` },
  });
export const callOp = (ctx: Context, name: string, input: Json): Promise<Result<object>> =>
  opOf(name)?.invoke(ctx, input) ?? Promise.resolve(unknownCall(name));

export const ENV_CARRIED: readonly string[] = op_list()
  .filter((op) => op.carries === "both" || op.carries === "env_given")
  .map((op) => op.name);
export const HANDED_OPS: readonly string[] = [
  ...op_list().filter((op) => op.carries === "both"),
  ...op_list().filter((op) => op.carries === "env"),
].map((op) => op.name);
