import type { Level, Preset } from "../driver/capabilities.ts";
import type { Parent } from "../handover/build.ts";
import type { Memory } from "../handover/memory.ts";
import type { Handover } from "../handover/skills.ts";
import type { Origin } from "./origin.ts";

export type CreateParams = {
  readonly harness: string;
  /** First message. Without it the thread is created idle and starts on the first thread_send. */
  readonly prompt?: string;
  readonly name?: string;
  readonly alias?: string;
  /** Relative paths resolve against the caller's workspace. */
  readonly cwd?: string;
  /** Default: the driver's default model. */
  readonly model?: string;
  readonly reasoning?: Level;
  /** Default: full-access. */
  readonly permission_preset?: Preset;
  /** Handed-over skills the first turn must activate. Needs `prompt`. */
  readonly skills?: readonly string[];
  readonly handover?: Handover;
  readonly memory?: Memory;
  /** The session the child can read for context. Default: the omo session making the call. */
  readonly parent?: Parent | "auto" | "none";
  /** Who is creating the thread, when the caller computed it (a device create does). Default: the caller. */
  readonly origin?: Origin;
  readonly add_dirs?: readonly string[];
  /** Strings appended to the harness's argv for a flag the driver does not model. */
  readonly extra_args?: readonly string[];
  readonly json_schema?: Readonly<Record<string, unknown>>;
  readonly idempotency_key?: string;
  /** A thread of the same harness whose conversation the new thread continues from a copy of. */
  readonly fork_from?: string;
  /** The surface to run on, by id; refused `unsupported` when it cannot run here. Default: the first usable. */
  readonly surface?: string;
};

/** What the parser hands over: `harness` may be missing and is refused with the id list. */
export type CreateInput = Omit<CreateParams, "harness"> & { readonly harness?: string };
