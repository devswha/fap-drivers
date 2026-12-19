import { connect } from "../../../../sdk.ts";
import { harnessSurface } from "../../surface.ts";
import { deviceOps } from "../device.ts";
import { outputOf, runSurface, STDIO } from "../people.ts";
import { withWaits } from "../waiting.ts";

export const usage = `  cli.ts thread <verb> [--flags]
                            a thread call with its parameters as flags: thread --help lists the
                            verbs, thread <verb> --help their flags. A message or prompt of - is
                            read from stdin. send and create take --wait [--wait-ms <n>]
                            [--json]: print the turn's response and exit 0 if it succeeded, 1 if
                            it failed or the call was refused, 2 if --wait-ms ran out. A usage
                            error exits 64`;

export const run = async (args: readonly string[]): Promise<boolean> => {
  const { asJson, words } = outputOf(args);
  let waited: number | undefined;
  const setExitCode = (code: number) => {
    waited = code;
  };
  const { thread, calls } = deviceOps(connect());
  const surface = harnessSurface({
    thread: withWaits(thread, { asJson, io: STDIO, setExitCode }),
    calls,
  });
  const code = await runSurface(surface, ["thread", ...words]);
  process.exitCode = waited ?? code;
  return true;
};
