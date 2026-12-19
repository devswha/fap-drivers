import { connect, Refusal } from "../../../../sdk.ts";
import { serve } from "../../http.ts";
import { option, print, stopSignal } from "../io.ts";

export const usage = `  cli.ts serve [--host <host>] [--port <port>]
                            serve the fleet read-only over HTTP (GET /v1/fleet,
                            /v1/fleet/events, /v1/nodes/<machine>/<thread>, /v1/health); a host
                            off the loopback needs OMO_HARNESS_SERVE_TOKEN`;

/** `cli.ts serve`: runs until SIGINT or SIGTERM; a refused bind exits 2. */
export const run = async (args: readonly string[]): Promise<boolean> => {
  const host = option(args, "--host");
  const port = option(args, "--port");
  let server: ReturnType<typeof serve>;
  try {
    server = serve(connect(), {
      ...(host === undefined ? {} : { host }),
      ...(port === undefined ? {} : { port: Number(port) }),
    });
  } catch (error) {
    if (!(error instanceof Refusal)) throw error;
    console.error(`${error.body.code}: ${error.body.message}`);
    process.exitCode = 2;
    return true;
  }
  print({ listening: `http://${server.hostname}:${server.port}` });
  const stopped = Promise.withResolvers<void>();
  stopSignal().addEventListener("abort", () => stopped.resolve(), { once: true });
  await stopped.promise;
  await server.stop(true);
  return true;
};
