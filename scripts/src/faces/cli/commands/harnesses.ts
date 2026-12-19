import { DEVICE_HELP, onMachine } from "../device.ts";
import { print } from "../io.ts";

export const usage = `  cli.ts harnesses [--account]
                            each harness with its surfaces; --account adds the sign-in state`;

const HELP = [
  "cli.ts harnesses [--account] [--device <name>]: each harness with its surfaces, as JSON",
  "",
  "flags:",
  `  ${"--account".padEnd(36)} Add each row's sign-in state.`,
  DEVICE_HELP,
].join("\n");

export const run = onMachine(HELP, async (machine, words) => {
  print(await machine.harnesses({ account: words.includes("--account") }));
  return true;
});
