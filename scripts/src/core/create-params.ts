import { LEVELS, PRESETS, type Level, type Preset } from "../driver/capabilities.ts";
import type { Parent } from "../handover/build.ts";
import type { Memory } from "../handover/memory.ts";
import type { Handover } from "../handover/skills.ts";
import { asText, isRecord, type Json } from "./files.ts";
import { parseOrigin, type Origin } from "./origin.ts";
import { Refusal } from "./result.ts";
import { absent, bad, choice, known, list, need, text } from "./wire.ts";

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

const ACCEPTED = [
  ["harness", "prompt", "name", "alias", "cwd", "model", "idempotency_key", "fork_from"],
  ["surface"],
  ["reasoning", "permission_preset", "skills", "add_dirs", "extra_args"],
  ["handover", "memory", "parent", "origin", "json_schema"],
].flat();

// The machine is chosen before the harness, on the client the call is made on, so a create that
// still names one is told where the name goes.
const refuseDevice = (json: Json): void => {
  if (!("device" in json)) return;
  throw new Refusal("invalid_arguments", "thread_create takes no device parameter.", {
    next_action: "Call device(name).thread_create.",
    details: { unknown: ["device"], accepted: ACCEPTED },
  });
};

const handover = (value: unknown): Handover | undefined => {
  if (absent(value)) return undefined;
  if (value === "all" || value === "none") return value;
  if (!isRecord(value)) return bad("handover", '"all", "none" or an object');
  const include = list(value, "include");
  const exclude = list(value, "exclude");
  const roots = list(value, "roots");
  return {
    ...(include === undefined ? {} : { include }),
    ...(exclude === undefined ? {} : { exclude }),
    ...(roots === undefined ? {} : { roots }),
  };
};

const memory = (value: unknown): Memory | undefined => {
  if (absent(value)) return undefined;
  if (value === "auto") return value;
  return isRecord(value)
    ? { dirs: list(value, "dirs") ?? [] }
    : bad("memory", '"auto" or { dirs }');
};

const parent = (value: unknown): Parent | "auto" | "none" | undefined => {
  if (absent(value)) return undefined;
  if (value === "auto" || value === "none") return value;
  if (!isRecord(value)) return bad("parent", '"auto", "none" or an object');
  const session_file = asText(value["session_file"]);
  const origin = asText(value["origin"]);
  return {
    thread: need(value, "thread"),
    ...(session_file === undefined ? {} : { session_file }),
    ...(origin === undefined ? {} : { origin }),
  };
};

const origin = (value: unknown): Origin | undefined => {
  if (absent(value)) return undefined;
  return isRecord(value) ? parseOrigin(value) : bad("origin", "an object");
};

const schema = (value: unknown): Json | undefined => {
  if (absent(value)) return undefined;
  return isRecord(value) ? value : bad("json_schema", "an object");
};

const texts = (json: Json) => {
  const harness = text(json, "harness");
  const prompt = text(json, "prompt");
  const name = text(json, "name");
  const alias = text(json, "alias");
  const cwd = text(json, "cwd");
  const model = text(json, "model");
  const idempotency_key = text(json, "idempotency_key");
  const fork_from = text(json, "fork_from");
  const surface = text(json, "surface");
  return {
    ...(harness === undefined ? {} : { harness }),
    ...(prompt === undefined ? {} : { prompt }),
    ...(name === undefined ? {} : { name }),
    ...(alias === undefined ? {} : { alias }),
    ...(cwd === undefined ? {} : { cwd }),
    ...(model === undefined ? {} : { model }),
    ...(idempotency_key === undefined ? {} : { idempotency_key }),
    ...(fork_from === undefined ? {} : { fork_from }),
    ...(surface === undefined ? {} : { surface }),
  };
};

export const createParams = (json: Json): CreateInput => {
  refuseDevice(json);
  known(json, ACCEPTED);
  const reasoning = choice(json, "reasoning", LEVELS);
  const permission_preset = choice(json, "permission_preset", PRESETS);
  const skills = list(json, "skills");
  const add_dirs = list(json, "add_dirs");
  const extra_args = list(json, "extra_args");
  const handed = handover(json["handover"]);
  const remembered = memory(json["memory"]);
  const from = parent(json["parent"]);
  const by = origin(json["origin"]);
  const json_schema = schema(json["json_schema"]);
  return {
    ...texts(json),
    ...(reasoning === undefined ? {} : { reasoning }),
    ...(permission_preset === undefined ? {} : { permission_preset }),
    ...(skills === undefined ? {} : { skills }),
    ...(add_dirs === undefined ? {} : { add_dirs }),
    ...(extra_args === undefined ? {} : { extra_args }),
    ...(handed === undefined ? {} : { handover: handed }),
    ...(remembered === undefined ? {} : { memory: remembered }),
    ...(from === undefined ? {} : { parent: from }),
    ...(by === undefined ? {} : { origin: by }),
    ...(json_schema === undefined ? {} : { json_schema }),
  };
};
