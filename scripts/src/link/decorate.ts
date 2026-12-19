import { join } from "node:path";
import type { Settings } from "../core/env-secrets/env.ts";
import { asText, isRecord } from "../core/disk/files.ts";
import { quote } from "../device/reach.ts";

const MOVED = ["result_path", "events_path", "receipt_path"];
const CLI = join(import.meta.dir, "..", "..", "cli.ts");

// A path in the answer names a file on that machine, so it is handed over as `remote_*`, and the
// host's watch line, a shell command for its own machine, is answered with one for the caller's:
// the CLI there follows the thread through the Link, so the command works whatever route the
// caller has, on a machine with no reach of its own to wrap the host's line in.
export const decorate = (settings: Settings, device: string, value: unknown): unknown => {
  if (Array.isArray(value)) return value.map((item) => decorate(settings, device, item));
  if (!isRecord(value)) return value;
  const renamed = Object.fromEntries(
    Object.entries(value).map(([key, item]): [string, unknown] => [
      MOVED.includes(key) ? `remote_${key}` : key,
      decorate(settings, device, item),
    ]),
  );
  // A turn receipt carries the thread and turn its watch line is about; anything else that holds
  // one is not a receipt, and its line is left as the host wrote it.
  const thread = asText(value["thread"]);
  const turn_id = asText(value["turn_id"]);
  if (asText(value["watch_command"]) === undefined || thread === undefined || turn_id === undefined)
    return renamed;
  // Every word is quoted: the reach may name the machine as its roster does (`builder[CLI]`), a
  // pattern to the caller's shell, and the thread and turn are words the host chose.
  return {
    ...renamed,
    device,
    watch_command: `FAP_DRIVERS_STATE=${quote(settings.stateDir)} bun ${quote(CLI)} watch ${quote(`${device}/${thread}`)} --from ${quote(turn_id)}`,
  };
};
