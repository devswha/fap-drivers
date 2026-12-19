import { connect, host } from "../../../sdk.ts";
import { option, print, reported } from "./io.ts";

// `events` and `poll` as another machine asks for them, answered by the SDK's host, and `events`
// by hand, which follows a thread wherever it lives.

const fromFlags = (args: readonly string[]) => {
  const from_seq = option(args, "--from-seq");
  const from_turn = option(args, "--from-turn");
  return {
    ...(from_seq === undefined ? {} : { from_seq: Number(from_seq) }),
    ...(from_turn === undefined ? {} : { from_turn }),
  };
};

const streamOf = (thread: string, args: readonly string[]) => ({
  thread,
  all_scope: args.includes("--all-scope"),
  until_idle: args.includes("--until-idle"),
  replay: args.includes("--replay"),
  ...fromFlags(args),
});

export const events = (thread: string, args: readonly string[], byId: boolean) =>
  reported(async () => {
    const client = connect();
    const params = streamOf(thread, args);
    const cursor = args.includes("--cursor");
    const lines =
      cursor || args.includes("--protocol")
        ? host.events(client.settings, { ...params, byId, cursor })
        : client.events(params);
    for await (const line of lines) print(line);
  });

// The other end of a device subscription over herdr-core: one short read, its events, then the
// `seq` the next read starts after.
export const poll = (thread: string, args: readonly string[], byId: boolean) =>
  reported(async () => {
    const wait_ms = Number(option(args, "--wait-ms") ?? "0");
    const read = await host.poll(connect().settings, { ...streamOf(thread, args), byId }, wait_ms);
    for (const event of read.events) print(event);
    print({ kind: "cursor", seq: read.seq });
  });
