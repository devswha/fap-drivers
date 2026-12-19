import { host, type Received } from "../../../../sdk.ts";
import { print } from "../io.ts";

export const usage = `  cli.ts call <op> ['<json>' | -] [--device <name>]
                            run one SDK call, on this machine or on the named one, and print
                            its JSON result; its parameters are the JSON argument, or stdin
                            with -, or {} with neither (stdin is then never read); with
                            --envelope stdin is { params, env }, env being what the calling
                            machine's caller handed over, which a runner this call starts is
                            handed`;

/** One call a script or another machine sent through `through`: its parameters, the answer out. */
export const answered = async (args: readonly string[], through: Received): Promise<boolean> => {
  const [op, first, ...after] = args;
  if (op === undefined) return false;
  const given = first !== undefined && !first.startsWith("--") ? first : undefined;
  const flags = given === undefined ? args.slice(1) : after;
  const stdin = given === "-" || host.sent_on_stdin(flags, through);
  const input: unknown = JSON.parse((stdin ? await Bun.stdin.text() : given) || "{}");
  print(await host.answer_call(op, input, flags, through));
  return true;
};

export const run = (args: readonly string[]): Promise<boolean> => answered(args, "call");
