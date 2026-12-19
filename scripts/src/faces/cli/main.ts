import { readdir } from "node:fs/promises";
import { join } from "node:path";

// A command is one file of ./commands, named as it is typed. It exports `usage`, its lines of the
// usage text (empty for a command only another machine runs), and `run`, which answers false when
// its words are a usage error. Adding a command is adding a file.
type Command = {
  readonly usage: string;
  readonly run: (args: readonly string[]) => Promise<boolean>;
};

const COMMANDS = join(import.meta.dir, "commands");

const isCommand = (loaded: unknown): loaded is Command =>
  typeof loaded === "object" &&
  loaded !== null &&
  "usage" in loaded &&
  typeof loaded.usage === "string" &&
  "run" in loaded &&
  typeof loaded.run === "function";

const load = async (name: string): Promise<Command> => {
  const loaded: unknown = await import(join(COMMANDS, `${name}.ts`));
  if (!isCommand(loaded)) throw new TypeError(`commands/${name}.ts must export usage and run.`);
  return loaded;
};

/** `cli.ts <command> [words]`: anything that is not a command prints the usage and exits 2. */
export const main = async ([command, ...args]: readonly string[]): Promise<void> => {
  const names = (await readdir(COMMANDS))
    .filter((file) => file.endsWith(".ts"))
    .map((file) => file.slice(0, -".ts".length))
    .sort();
  if (command !== undefined && names.includes(command) && (await (await load(command)).run(args)))
    process.exit();
  const usages = await Promise.all(names.map(async (name) => (await load(name)).usage));
  console.error(["usage:", ...usages.filter((usage) => usage !== "")].join("\n"));
  process.exitCode = 2;
};
