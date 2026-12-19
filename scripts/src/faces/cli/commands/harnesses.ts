import { connect } from "../../../../sdk.ts";
import { print } from "../io.ts";

export const usage = `  cli.ts harnesses [--account]
                            each harness with its surfaces; --account adds the sign-in state`;

// Flags are read after the first word, as this command always read them, so its output stays as
// it was: a lone `harnesses --account` lists no sign-in state.
export const run = async ([, ...rest]: readonly string[]): Promise<boolean> => {
  print(await connect().harnesses({ account: rest.includes("--account") }));
  return true;
};
