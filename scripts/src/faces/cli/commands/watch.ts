import { connect, eventLine } from "../../../../sdk.ts";
import { option, reported, stopSignal } from "../io.ts";

export const usage = `  cli.ts watch <thread> [--from <turn>] [--follow]
                            print one short line per event; exits when the thread is idle
                            unless --follow is given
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
      return;
    }
    const from_turn = option(args, "--from");
    const stream = client.events({
      thread: target,
      all_scope: true,
      until_idle: !args.includes("--follow"),
      ...(from_turn === undefined ? {} : { from_turn }),
    });
    for await (const event of stream) console.log(eventLine(event));
  });
  return true;
};
