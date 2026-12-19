import { host, type Received } from "../../../../sdk.ts";
import { print } from "../io.ts";

export const usage = `  cli.ts call <op> [--device <name>]
                            run one SDK call with JSON parameters on stdin, on this machine or
                            on the named one, and print its JSON result; with --envelope stdin
                            is { params, env }, env being what the calling machine's caller
                            handed over, which a runner this call starts is handed`;

/** One call a script or another machine sent through `through`: JSON on stdin, the answer out. */
export const answered = async (args: readonly string[], through: Received): Promise<boolean> => {
  const [op, ...flags] = args;
  if (op === undefined) return false;
  const input: unknown = JSON.parse((await Bun.stdin.text()) || "{}");
  print(await host.answer_call(op, input, flags, through));
  return true;
};

export const run = (args: readonly string[]): Promise<boolean> => answered(args, "call");
