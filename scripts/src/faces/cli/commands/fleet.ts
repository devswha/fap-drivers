import {
  apply_fleet_event,
  connect,
  option,
  type FleetParams,
  type FleetSnapshot,
} from "../../../../sdk.ts";
import { renderFleet } from "../fleet-render.ts";
import { print, reported, stopSignal } from "../io.ts";

export const usage = `  cli.ts fleet [--json] [--local | --machines <a,b>] [--archived]
                            every harness thread on every reachable machine as a tree, or the
                            snapshot as JSON
  cli.ts fleet --watch [--json] [fleet flags]
                            draw the tree again on every change, or print each change as one
                            JSON line; ends on SIGINT or SIGTERM`;

// `--machines` with no list after it is a usage error, never a silent "all".
const fleetOptions = (args: readonly string[]): FleetParams | undefined => {
  const listed = option(args, "--machines");
  if (args.includes("--machines") && (listed === undefined || listed.startsWith("--"))) {
    return undefined;
  }
  const machines = args.includes("--local") ? "local" : listed?.split(",").filter(Boolean);
  return {
    ...(machines === undefined ? {} : { machines }),
    ...(args.includes("--archived") ? { include_archived: true } : {}),
  };
};

const EMPTY: FleetSnapshot = { as_of: "", machines: [], nodes: [], roots: [], external: [] };

const render = (snapshot: FleetSnapshot): string => {
  const width = process.stdout.isTTY ? process.stdout.columns : undefined;
  return renderFleet(snapshot, { now: Date.now(), ...(width === undefined ? {} : { width }) });
};

// With --json each event is one line; otherwise the tree is drawn again after each event, over
// the last one on a terminal.
const watchFleet = async (params: FleetParams, asJson: boolean): Promise<void> => {
  let snapshot = EMPTY;
  for await (const event of connect().fleet_events({ ...params, signal: stopSignal() })) {
    if (asJson) {
      print(event);
      continue;
    }
    snapshot = apply_fleet_event(snapshot, event, Date.now);
    const text = render(snapshot);
    process.stdout.write(process.stdout.isTTY ? `\u001b[2J\u001b[H${text}\n` : `${text}\n\n`);
  }
};

/** `cli.ts fleet`: false when the flags are a usage error. */
export const run = async (args: readonly string[]): Promise<boolean> => {
  const params = fleetOptions(args);
  if (params === undefined) return false;
  if (args.includes("--watch")) {
    await reported(() => watchFleet(params, args.includes("--json")));
    return true;
  }
  const result = await connect().fleet(params);
  if (args.includes("--json") || result.kind === "error") {
    print(result);
    if (result.kind === "error") process.exitCode = 1;
    return true;
  }
  console.log(render(result));
  return true;
};
