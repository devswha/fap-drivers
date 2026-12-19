import { connect } from "../../../../sdk.ts";
import { harnessSurface } from "../../surface.ts";
import { deviceOps } from "../device.ts";
import { runSurface } from "../people.ts";

export const usage = `  cli.ts mcp [--http --token-env <NAME>] [--read-only] [--only <tools>] [--exclude <tools>]
                            serve every call but the internal ones as an MCP tool named as the
                            SDK names it (thread_send, harnesses): over stdio, or with --http on
                            loopback, where each request needs the bearer token held in $NAME;
                            mcp --help says more`;

// The surface the command line runs (surface.ts), served whole by the vendored library's MCP
// server: each tool keeps its call's schema, with the optional `device` of a call that runs on one
// machine (device.ts) and without the command line's --wait and stdin.
export const run = async (args: readonly string[]): Promise<boolean> => {
  process.exitCode = await runSurface(harnessSurface(deviceOps(connect())), ["mcp", ...args]);
  return true;
};
