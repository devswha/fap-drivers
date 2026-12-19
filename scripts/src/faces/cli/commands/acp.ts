import { acp, connect, option, PRESETS, type Preset } from "../../../../sdk.ts";
import { serveFace } from "../../acp/serve.ts";
import { stopSignal } from "../io.ts";

export const usage = `  cli.ts acp --harness <id> [--surface <id>] [--device <name>] [--preset <preset>]
             [--keep-running]
                            serve an ACP agent on stdin and stdout: an editor started with this
                            command drives threads of that harness, on this machine or on
                            <name>; a session is a thread, and --preset is the preset of the
                            sessions it creates. When the editor goes (its input ends, or
                            SIGTERM, SIGINT or SIGHUP), the turns it started are interrupted
                            unless --keep-running`;

const VALUED = ["--harness", "--surface", "--device", "--preset"];
const FLAGS = ["--keep-running"];

const wellFormed = (args: readonly string[]): boolean => {
  for (let at = 0; at < args.length; at += 1) {
    const word = args[at] ?? "";
    if (FLAGS.includes(word)) continue;
    const value = args[at + 1];
    if (!VALUED.includes(word) || value === undefined || value.startsWith("-")) return false;
    at += 1;
  }
  return true;
};

const isPreset = (value: string): value is Preset => PRESETS.some((preset) => preset === value);

export const run = async (args: readonly string[]): Promise<boolean> => {
  const harness = option(args, "--harness");
  const preset = option(args, "--preset");
  if (!wellFormed(args) || harness === undefined) return false;
  if (preset !== undefined && !isPreset(preset)) return false;
  const surface = option(args, "--surface");
  const device = option(args, "--device");
  const client = connect();
  const write = (frame: unknown): void => {
    process.stdout.write(`${JSON.stringify(frame)}\n`);
  };
  try {
    await serveFace(
      device === undefined ? client.here : client.device(device),
      {
        harness,
        ...(surface === undefined ? {} : { surface }),
        ...(preset === undefined ? {} : { preset }),
        ...(args.includes("--keep-running") ? { keep_running: true } : {}),
      },
      {
        frames: acp.readFrames(Bun.stdin.stream(), () =>
          write(acp.errorReply(null, acp.ERRORS.parse_error, "A line is not a JSON object.")),
        ),
        write,
        stop: stopSignal(["SIGTERM", "SIGINT", "SIGHUP"]),
      },
    );
  } finally {
    await client.close();
  }
  return true;
};
