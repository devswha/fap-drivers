import { connect, type FleetParams } from "../../sdk.ts";
import { renderFleet } from "../core/fleet-render.ts";
import { applyEvent } from "../core/fleet-stream.ts";
import type { FleetSnapshot } from "../core/fleet.ts";
import { Refusal } from "../core/result.ts";
import { serve } from "../serve.ts";
import { option, print, reported, stopSignal } from "./io.ts";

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
    snapshot = applyEvent(snapshot, event, Date.now);
    const text = render(snapshot);
    process.stdout.write(process.stdout.isTTY ? `\u001b[2J\u001b[H${text}\n` : `${text}\n\n`);
  }
};

/** `cli.ts fleet`: false when the flags are a usage error. */
export const fleetCommand = async (args: readonly string[]): Promise<boolean> => {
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

/** `cli.ts serve`: runs until SIGINT or SIGTERM; a refused bind exits 2. */
export const serveCommand = async (args: readonly string[]): Promise<void> => {
  const host = option(args, "--host");
  const port = option(args, "--port");
  let server: ReturnType<typeof serve>;
  try {
    server = serve(connect().settings, {
      ...(host === undefined ? {} : { host }),
      ...(port === undefined ? {} : { port: Number(port) }),
    });
  } catch (error) {
    if (!(error instanceof Refusal)) throw error;
    console.error(`${error.body.code}: ${error.body.message}`);
    process.exitCode = 2;
    return;
  }
  print({ listening: `http://${server.hostname}:${server.port}` });
  const stopped = Promise.withResolvers<void>();
  stopSignal().addEventListener("abort", () => stopped.resolve(), { once: true });
  await stopped.promise;
  await server.stop(true);
};
