import { poll } from "../stream.ts";

export const usage = `  cli.ts poll <thread> [events flags] --wait-ms <n>
                            one short read for a reach that prints only at exit (herdr-core):
                            the new events, then {"kind":"cursor","seq":n}`;

export const run = async ([thread, ...rest]: readonly string[]): Promise<boolean> => {
  if (thread === undefined) return false;
  await poll(thread, rest, true);
  return true;
};
