import type { Driver, Surface } from "../../driver-kit/contract.ts";
import { pinnedSurface } from "../drivers/drivers.ts";
import { harnessBinary, resolveSettings } from "../env-secrets/env.ts";
import { type RunnerOptions } from "./lifetime.ts";
import { Refusal } from "../primitives/result.ts";
import { type ThreadRecord } from "../thread-store/store.ts";

type Loaded =
  | { readonly driver: Driver; readonly surface: Surface; readonly binary: string }
  | { readonly error: string };

// The runner opens the thread's recorded surface, never the driver's own fields.
export const loadDriver = async (record: ThreadRecord, options: RunnerOptions): Promise<Loaded> => {
  const pinned = await pinnedSurface(record, options.builtin_dir);
  if (!("driver" in pinned)) return { error: `driver_changed: ${pinned.reason}` };
  try {
    return {
      ...pinned,
      binary: harnessBinary(resolveSettings(), pinned.driver, record.binary),
    };
  } catch (error) {
    if (error instanceof Refusal) return { error: `${error.body.code}: ${error.message}` };
    throw error;
  }
};
