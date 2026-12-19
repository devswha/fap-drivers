import { connect } from "../../../../sdk.ts";
import { print } from "../io.ts";

export const usage = `  cli.ts models <harness> [--refresh]`;

export const run = async ([harness, ...rest]: readonly string[]): Promise<boolean> => {
  if (harness === undefined) return false;
  print(await connect().models({ harness, refresh: rest.includes("--refresh") }));
  return true;
};
