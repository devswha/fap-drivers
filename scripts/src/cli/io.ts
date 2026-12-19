import { Refusal } from "../core/result.ts";

export const print = (value: unknown): void => {
  console.log(JSON.stringify(value));
};

export const option = (args: readonly string[], name: string): string | undefined => {
  const at = args.indexOf(name);
  return at === -1 ? undefined : args[at + 1];
};

// A watch or an event stream that cannot find its thread says so on stderr and exits 1.
export const reported = async (run: () => Promise<void>): Promise<void> => {
  try {
    await run();
  } catch (error) {
    if (!(error instanceof Refusal)) throw error;
    console.error(`${error.body.code}: ${error.body.message}`);
    process.exitCode = 1;
  }
};

// Device reads and subscriptions run through child reaches of their own, which a plain kill
// would orphan, so a stop signal ends a long command the orderly way.
export const stopSignal = (): AbortSignal => {
  const stop = new AbortController();
  for (const name of ["SIGTERM", "SIGINT"] as const) {
    process.once(name, () => {
      stop.abort();
    });
  }
  return stop.signal;
};
