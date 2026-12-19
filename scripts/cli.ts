#!/usr/bin/env bun
import { connect, eventLine, type Created, type DeviceCalls, type DeviceThread } from "./sdk.ts";
import { fleetCommand, serveCommand } from "./src/cli/fleet.ts";
import { option, print, reported, stopSignal } from "./src/cli/io.ts";
import { LOCAL } from "./src/device/reach.ts";
import { createParams } from "./src/core/create-params.ts";
import type { Json } from "./src/core/files.ts";
import { pollThread, startSeq, watchAll, type EventsParams } from "./src/core/follow.ts";
import { Refusal, settle, type Result } from "./src/core/result.ts";
import { clientOf } from "./src/connect.ts";
import { resolveSettings } from "./src/core/env.ts";
import { harnessesParams } from "./src/device/harnesses.ts";
import { forwardedCreate, forwardedReceipt, unwrap } from "./src/device/forwarded.ts";
import { ENV_CARRIED, FORWARDED_CALL } from "./src/device/remote.ts";
import {
  closeParams,
  fleetLocalParams,
  fleetParams,
  interruptParams,
  listParams,
  modelsParams,
  readParams,
  renameParams,
  sendParams,
  setModelParams,
  setReasoningParams,
} from "./src/core/wire.ts";

const USAGE = `usage:
  cli.ts call <op> [--device <name>]
                            run one SDK call with JSON parameters on stdin, on this machine or
                            on the named one, and print its JSON result; with --envelope stdin
                            is { params, env }, env being what the calling machine's caller
                            handed over, which a runner this call starts is handed
  cli.ts events <thread> [--from-seq <n>] [--from-turn <turn>] [--replay] [--until-idle]
                [--cursor]  print each event whole as one JSON line; --cursor first prints
                            {"kind":"cursor","seq":n}, the seq the events start after
  cli.ts watch <thread> [--from <turn>] [--follow]
                            print one short line per event; exits when the thread is idle
                            unless --follow is given
  cli.ts watch --all        follow every thread of the state folder until killed
  cli.ts poll <thread> [events flags] --wait-ms <n>
                            one short read for a reach that prints only at exit (herdr-core):
                            the new events, then {"kind":"cursor","seq":n}
  cli.ts models <harness> [--refresh]
  cli.ts harnesses [--account]
                            each harness with its surfaces; --account adds the sign-in state
  cli.ts fleet [--json] [--local | --machines <a,b>] [--archived]
                            every harness thread on every reachable machine as a tree, or the
                            snapshot as JSON
  cli.ts fleet --watch [--json] [fleet flags]
                            draw the tree again on every change, or print each change as one
                            JSON line; ends on SIGINT or SIGTERM
  cli.ts serve [--host <host>] [--port <port>]
                            serve the fleet read-only over HTTP (GET /v1/fleet,
                            /v1/fleet/events, /v1/nodes/<machine>/<thread>, /v1/health); a host
                            off the loopback needs OMO_HARNESS_SERVE_TOKEN`;

type Calls = DeviceCalls<Created | DeviceThread>;

const dispatch = (client: Calls, op: string, json: Json): Promise<Result<object>> => {
  switch (op) {
    case "harnesses":
      return client.harnesses(harnessesParams(json));
    case "models":
      return client.models(modelsParams(json));
    case "thread_create":
      return client.thread_create({ harness: "", ...createParams(json) });
    case "thread_list":
      return client.thread_list(listParams(json));
    case "thread_read":
      return client.thread_read(readParams(json));
    case "thread_send":
      return client.thread_send(sendParams(json));
    case "thread_interrupt":
      return client.thread_interrupt(interruptParams(json));
    case "thread_close":
      return client.thread_close(closeParams(json));
    case "thread_rename":
      return client.thread_rename(renameParams(json));
    case "thread_set_model":
      return client.thread_set_model(setModelParams(json));
    case "thread_set_reasoning":
      return client.thread_set_reasoning(setReasoningParams(json));
    case "fleet_local":
      return client.fleet_local(fleetLocalParams(json));
    default:
      throw new Refusal("invalid_arguments", `Unknown call "${op}".`);
  }
};

// Without the flag the calls are the top-level ones. A flag with no name after it must not fall
// back to them without saying so.
// A call forwarded from another machine says whether its caller was given an env, and carries
// what that caller handed over; the client here answers as that caller's would.
const callsOf = (
  args: readonly string[],
  env_given?: boolean,
  handed?: Record<string, string>,
): Calls => {
  const client =
    env_given === undefined && handed === undefined
      ? connect()
      : clientOf({
          ...resolveSettings(handed === undefined ? {} : { handed_env: handed }),
          ...(env_given === undefined ? {} : { env_given }),
        });
  const name = option(args, "--device");
  if (name !== undefined) return client.device(name);
  if (!args.includes("--device")) return client;
  throw new Refusal("invalid_arguments", "--device needs a machine name.");
};

const call = async (op: string, args: readonly string[], forwarded = false): Promise<void> => {
  const input: unknown = JSON.parse((await Bun.stdin.text()) || "{}");
  const { json: received, env } = unwrap(input, args);
  // Taken out only where it is carried and well formed; anywhere else it stays, and the call's
  // parser refuses it as unknown.
  const carried = ENV_CARRIED.includes(op) && typeof received["env_given"] === "boolean";
  const { env_given, ...rest } = received;
  const json = carried ? rest : received;
  // A forwarded call without the fact, or the plain `call <op> --device local` an older skill
  // forwards, comes from a caller this skill no longer speaks with: reading the missing fact as
  // false could let a client given env reach a shared server.
  const legacy = !forwarded && option(args, "--device") === LOCAL;
  const outdated = ENV_CARRIED.includes(op) && (forwarded ? !carried : legacy);
  // The fleet spans every machine, so it is a top-level call and never runs on one device.
  const result = await settle(async () => {
    if (outdated) {
      throw new Refusal(
        "invalid_arguments",
        `A forwarded ${op} must say whether its caller was given env.`,
        {
          next_action: "Install the current skill on the calling machine: device(name).install().",
          details: { reason: "caller_outdated" },
        },
      );
    }
    if (op === "fleet") return { result: await connect().fleet(fleetParams(json)) };
    if (forwarded && op === "thread_receipt")
      return { result: await forwardedReceipt(json, env_given === true) };
    const answer = await dispatch(
      callsOf(args, carried ? env_given === true : undefined, env),
      op,
      json,
    );
    return {
      result: forwarded && op === "thread_create" ? await forwardedCreate(json, answer) : answer,
    };
  });
  print(result.kind === "ok" ? result.result : result);
};

const events = (thread: string, args: readonly string[]) =>
  reported(async () => {
    const from_seq = option(args, "--from-seq");
    const from_turn = option(args, "--from-turn");
    const client = connect();
    const scope = { thread, all_scope: true, until_idle: args.includes("--until-idle") };
    const params: EventsParams = {
      ...scope,
      replay: args.includes("--replay"),
      ...(from_seq === undefined ? {} : { from_seq: Number(from_seq) }),
      ...(from_turn === undefined ? {} : { from_turn }),
    };
    // A device subscription (src/device/streams.ts) learns where it starts before any event, and
    // the events then follow from exactly there, so a cut before the first one loses nothing.
    if (!args.includes("--cursor")) {
      for await (const event of client.events(params)) print(event);
      return;
    }
    const seq = await startSeq(client.settings, params);
    print({ kind: "cursor", seq });
    for await (const event of client.events({ ...scope, from_seq: seq + 1 })) print(event);
  });

// The other end of a device subscription over herdr-core (src/device/streams.ts): one short read,
// its events, then the `seq` the next read starts after.
const poll = (thread: string, args: readonly string[]) =>
  reported(async () => {
    const from_seq = option(args, "--from-seq");
    const from_turn = option(args, "--from-turn");
    const client = connect();
    const read = await pollThread(
      client.settings,
      {
        thread,
        all_scope: true,
        replay: args.includes("--replay"),
        until_idle: args.includes("--until-idle"),
        ...(from_seq === undefined ? {} : { from_seq: Number(from_seq) }),
        ...(from_turn === undefined ? {} : { from_turn }),
      },
      Number(option(args, "--wait-ms") ?? "0"),
    );
    for (const event of read.events) print(event);
    print({ kind: "cursor", seq: read.seq });
  });

const watch = (target: string, args: readonly string[]) =>
  reported(async () => {
    const client = connect();
    if (target === "--all") {
      for await (const line of watchAll(client.settings, stopSignal())) {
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

const [command, target, ...rest] = process.argv.slice(2);
switch (command) {
  case "fleet":
    if (!(await fleetCommand(process.argv.slice(3)))) break;
    process.exit();
    break;
  case "serve":
    await serveCommand(process.argv.slice(3));
    process.exit();
    break;
  case "call":
    if (target === undefined) break;
    await call(target, rest);
    process.exit();
    break;
  case FORWARDED_CALL:
    if (target === undefined) break;
    await call(target, ["--device", LOCAL, ...rest], true);
    process.exit();
    break;
  case "events":
    if (target === undefined) break;
    await events(target, rest);
    process.exit();
    break;
  case "poll":
    if (target === undefined) break;
    await poll(target, rest);
    process.exit();
    break;
  case "watch":
    if (target === undefined) break;
    await watch(target, rest);
    process.exit();
    break;
  case "models":
    if (target === undefined) break;
    print(await connect().models({ harness: target, refresh: rest.includes("--refresh") }));
    process.exit();
    break;
  case "harnesses":
    print(await connect().harnesses({ account: rest.includes("--account") }));
    process.exit();
    break;
  case undefined:
  default:
    break;
}
console.error(USAGE);
process.exitCode = 2;
