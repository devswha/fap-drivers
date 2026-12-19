import { constants } from "node:os";
import { connect, eventLine, option, release_watches } from "../../../../sdk.ts";
import { reported, stopSignal } from "../io.ts";
import { vocabularyFlag } from "../stream.ts";

// A stop signal drops a one-thread watch's watcher marker (core/process/watchers.ts) and then exits as
// the signal would; a default kill would leave the marker for the next fleet read to clear.
const exitOnStop = (): void => {
  for (const name of ["SIGTERM", "SIGINT"] as const) {
    process.once(name, () => {
      void release_watches().finally(() => process.exit(128 + constants.signals[name]));
    });
  }
};

export const usage = `  cli.ts watch <thread> [--from <turn>] [--follow] [--vocabulary 2]
                            print one short line per event; exits when the thread is idle
                            unless --follow is given; --vocabulary 2 prints the entity events
  cli.ts watch --all        follow every thread of the state folder until killed`;

export const run = async ([target, ...args]: readonly string[]): Promise<boolean> => {
  if (target === undefined) return false;
  await reported(async () => {
    const client = connect();
    if (target === "--all") {
      for await (const line of client.watch_all(stopSignal())) {
        const text = "event" in line ? eventLine(line.event) : `notice ${line.notice}`;
        console.log(`${line.name} ${text}`);
      }
      // The per-thread streams end on their own once stopped; their markers go before the exit.
      await release_watches();
      return;
    }
    exitOnStop();
    const from_turn = option(args, "--from");
    const vocabulary = vocabularyFlag(args);
    const stream = client.events({
      thread: target,
      all_scope: true,
      until_idle: !args.includes("--follow"),
      ...(from_turn === undefined ? {} : { from_turn }),
      ...(vocabulary === undefined ? {} : { vocabulary }),
    });
    for await (const event of stream) console.log(eventLine(event));
  });
  return true;
};
