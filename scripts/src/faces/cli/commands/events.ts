import { events } from "../stream.ts";

export const usage = `  cli.ts events <thread> [--from-seq <n>] [--from-turn <turn>] [--replay] [--until-idle]
                [--cursor]  print each event whole as one JSON line; --cursor first prints
                            {"kind":"cursor","seq":n}, the seq the events start after`;

export const run = async ([thread, ...rest]: readonly string[]): Promise<boolean> => {
  if (thread === undefined) return false;
  await events(thread, rest, rest.includes("--cursor"));
  return true;
};
