import { connect } from "../../../sdk.ts";
import {
  runCli,
  type CliIo,
  type Ops,
  type SurfaceDefinition,
} from "../../../vendor/surface/index.ts";
import { harnessSurface } from "../surface.ts";
import { deviceOps } from "./device.ts";

// The commands a person types that are calls of the surface (surface.ts): `cli.ts thread send
// --thread t --message hi`, `cli.ts devices`. The library prints an answer as JSON and a refusal
// as `error: <code>: <message>` with exit code 1. A usage error exits 64 here instead of the
// library's 2, because 2 is what `thread send --wait` answers for a turn still running when its
// wait ran out, and one code keeps one meaning.

const LIBRARY_USAGE = 2;
export const USAGE = 64;

export type Io = Pick<CliIo, "out" | "err" | "stdin">;

// Through console, which has written a line when it returns: main exits the process as soon as a
// command is done, and a process.stdout.write still pending then cuts a long answer short.
export const STDIO: Io = {
  out: (text) => console.log(text),
  err: (text) => console.error(text),
  stdin: () => Bun.stdin.stream(),
};

// `--json` with nothing or another flag after it asks for JSON out, as `thread send --wait --json`
// does. The library reads `--json <object>` as the whole input, and an object never starts with -.
const isJsonSwitch = (args: readonly string[], at: number): boolean =>
  args[at] === "--json" && (args[at + 1] ?? "-").startsWith("-");

export const outputOf = (args: readonly string[]) => {
  const words = args.filter((_, at) => !isJsonSwitch(args, at));
  return { asJson: words.length < args.length, words };
};

// The library's help for a command lists `--json <object>`, the whole input. The bare `--json` of
// this command line is listed beside it, in the flags' columns.
const INPUT_FORM = "  --json <object>, --input <file|->";
const OUTPUT_SWITCH = `  ${"--json".padEnd(36)} print the answer as JSON (with --wait: the whole read)`;

const withSwitch = (help: string): string =>
  help
    .split("\n")
    .flatMap((line) => (line.startsWith(INPUT_FORM) ? [OUTPUT_SWITCH, line] : [line]))
    .join("\n");

export const runSurface = async (
  surface: SurfaceDefinition<Ops>,
  argv: readonly string[],
): Promise<number> => {
  const help = argv.includes("--help") || argv.includes("-h");
  const out = help ? (text: string) => STDIO.out(withSwitch(text)) : STDIO.out;
  const code = await runCli(surface, argv, { ...STDIO, out, cli: "cli.ts" });
  return code === LIBRARY_USAGE ? USAGE : code;
};

/** The `run` of a command that is one call of the surface: `cli.ts <name> [--flags]`. */
export const callCommand =
  (name: string) =>
  async (args: readonly string[]): Promise<boolean> => {
    const { words } = outputOf(args);
    process.exitCode = await runSurface(harnessSurface(deviceOps(connect())), [name, ...words]);
    return true;
  };
