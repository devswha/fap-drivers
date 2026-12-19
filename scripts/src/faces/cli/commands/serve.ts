import { connect, option, Refusal } from "../../../../sdk.ts";
import { serve } from "../../http.ts";
import { print, stopSignal } from "../io.ts";

export const usage = `  cli.ts serve [--host <host>] [--port <port>]
                            serve the fleet read-only over HTTP (GET /v1/fleet,
                            /v1/fleet/events, /v1/nodes/<machine>/<thread>, /v1/health); a host
                            off the loopback needs FAP_DRIVERS_SERVE_TOKEN`;

// A port is a whole number from 0 (any free one) to 65535.
const portOf = (text: string | undefined): number | undefined => {
  const port = text !== undefined && /^\d+$/.test(text) ? Number(text) : Number.NaN;
  return port <= 65_535 ? port : undefined;
};

const refused = (code: string, message: string): boolean => {
  console.error(`${code}: ${message}`);
  process.exitCode = 2;
  return true;
};

// What the system answers when it will not listen there: the port is taken, or not this user's.
const listenFailure = (error: unknown) =>
  error instanceof Error && "syscall" in error && "code" in error && typeof error.code === "string"
    ? { code: error.code, message: error.message }
    : undefined;

/** `cli.ts serve`: runs until SIGINT or SIGTERM; a bad port or a refused bind exits 2. */
export const run = async (args: readonly string[]): Promise<boolean> => {
  const host = option(args, "--host");
  const given = option(args, "--port");
  const port = portOf(given);
  if (args.includes("--port") && port === undefined)
    return refused(
      "invalid_arguments",
      `--port takes a port from 0 to 65535, not ${given ?? "nothing"}.`,
    );
  let server: ReturnType<typeof serve>;
  try {
    server = serve(connect(), {
      ...(host === undefined ? {} : { host }),
      ...(port === undefined ? {} : { port }),
    });
  } catch (error) {
    if (error instanceof Refusal) return refused(error.body.code, error.body.message);
    const failed = listenFailure(error);
    if (failed === undefined) throw error;
    return refused(failed.code, failed.message);
  }
  print({ listening: `http://${server.hostname}:${server.port}` });
  const stopped = Promise.withResolvers<void>();
  stopSignal().addEventListener("abort", () => stopped.resolve(), { once: true });
  await stopped.promise;
  await server.stop(true);
  return true;
};
