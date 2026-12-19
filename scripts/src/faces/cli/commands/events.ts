import { events } from "../stream.ts";

export const usage = `  cli.ts events <thread> [--from-seq <n>] [--from-turn <turn>] [--replay] [--until-idle]
                [--vocabulary 2] [--cursor]
                            print each event whole as one JSON line; --vocabulary 2 prints
                            the entity vocabulary; --cursor first prints
                            {"kind":"cursor","seq":n}, the seq the events start after`;

export const run = async ([thread, ...rest]: readonly string[]): Promise<boolean> => {
  if (thread === undefined) return false;
  // Run by hand: a name, the start of an id or a whole id, with or without --cursor. Only a
  // versioned stream asks by whole id, with `--selector exact` (commands/stream.ts).
  await events(thread, rest, false);
  return true;
};
