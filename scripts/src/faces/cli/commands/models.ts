import { DEVICE_HELP, onMachine } from "../device.ts";
import { print } from "../io.ts";

export const usage = `  cli.ts models <harness> [--refresh]`;

const HELP = [
  "cli.ts models <harness> [--refresh] [--device <name>]: the models a harness offers, as JSON",
  "",
  "flags:",
  `  ${"--refresh".padEnd(36)} Ask the harness again, past the cache.`,
  DEVICE_HELP,
].join("\n");

export const run = onMachine(HELP, async (machine, [harness, ...rest]) => {
  if (harness === undefined) return false;
  print(await machine.models({ harness, refresh: rest.includes("--refresh") }));
  return true;
});
