import { DEVICE_HELP, onMachine } from "../device.ts";
import { print } from "../io.ts";

export const usage = `  cli.ts harnesses [--harness <id>] [--account] [--refresh]
                            each harness with its surfaces; --account adds sign-in, --refresh bypasses probe caches`;

const HELP = [
  "cli.ts harnesses [--harness <id>] [--account] [--refresh] [--device <name>]: each harness with its surfaces, as JSON",
  "",
  "flags:",
  `  ${"--harness <id>".padEnd(36)} Check only this harness id.`,
  `  ${"--account".padEnd(36)} Add each row's sign-in state.`,
  `  ${"--refresh".padEnd(36)} Ask each binary and probe again, past caches.`,
  DEVICE_HELP,
].join("\n");

export const run = onMachine(HELP, async (machine, words) => {
  const at = words.indexOf("--harness");
  let harness: string | undefined;
  if (at !== -1) {
    const value = words[at + 1];
    if (value === undefined || value.startsWith("-")) return false;
    harness = value;
  }
  print(
    await machine.harnesses({
      account: words.includes("--account"),
      refresh: words.includes("--refresh"),
      ...(harness === undefined ? {} : { harness }),
    }),
  );
  return true;
});
