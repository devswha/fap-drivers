import { connect, host, option, Refusal, VOCABULARIES } from "../../../sdk.ts";
import { print, reported } from "./io.ts";

// `events` and `poll` as another machine asks for them, answered by the SDK's host, and `events`
// by hand, which follows a thread wherever it lives.

/** `--vocabulary`, refused when it names one this skill does not serve. */
export const vocabularyFlag = (args: readonly string[]) => {
  const given = option(args, "--vocabulary");
  if (given === undefined) return undefined;
  const known = VOCABULARIES.find((each) => String(each) === given);
  if (known !== undefined) return known;
  throw new Refusal("invalid_arguments", `vocabulary must be one of ${VOCABULARIES.join(", ")}.`);
};

const fromFlags = (args: readonly string[]) => {
  const from_seq = option(args, "--from-seq");
  const from_turn = option(args, "--from-turn");
  const vocabulary = vocabularyFlag(args);
  return {
    ...(from_seq === undefined ? {} : { from_seq: Number(from_seq) }),
    ...(from_turn === undefined ? {} : { from_turn }),
    ...(vocabulary === undefined ? {} : { vocabulary }),
  };
};

// A versioned stream (`stream`, with --protocol) says its scope. An older machine's `poll` and
// `events --cursor`, and a person running `events`, cannot: they follow every workspace, as before.
const streamOf = (thread: string, args: readonly string[]) => ({
  thread,
  all_scope: !args.includes("--protocol") || args.includes("--all-scope"),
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

export const pollMany = (args: readonly string[]) =>
  reported(async () => {
    host.protocol(option(args, "--protocol"));
    const wait = option(args, "--wait-ms");
    const wakeSince = args.includes("--wake-since")
      ? (option(args, "--wake-since") ?? "")
      : undefined;
    const input: unknown = await Bun.stdin.json().catch((error: unknown) => {
      if (!(error instanceof SyntaxError)) throw error;
      throw new Refusal("invalid_arguments", "poll-many needs JSON on stdin.");
    });
    print(await host.poll_many(connect().settings, input, Number(wait), wakeSince));
  });
