import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { KIT_ENV } from "../../src/conformance/protocol.ts";
import { asText, isRecord, waitForFile, type Json } from "../../src/core/disk/files.ts";
import type { Reply } from "./fake-relay-wire.ts";
import { relayWorld } from "./fake-relay-world.ts";

// A stand-in for omo's own SDKs at their module boundary (plugin/runtime/thread-sdk/sdk.js and
// plugin/runtime/omo-sdk/sdk.js), answering from the relay world (fake-relay-world.ts) as omo's
// answer: each call's typed result, never a throw. The world's switches come from the `env` the
// SDK is created with. Every call is recorded as a `call` fact `{argv: ["sdk", <method>], args}`.

type Args = Readonly<Record<string, unknown>>;
type Options = { readonly env?: Readonly<Record<string, string | undefined>> };

const worldOf = (options: Options) => {
  const env = options.env ?? {};
  const world = relayWorld(env, true);
  const record = env[KIT_ENV.record] ?? "";
  const called = (method: string, args: Args): void => {
    appendFileSync(
      record,
      `${JSON.stringify({ pid: process.pid, kind: "call", argv: ["sdk", method], args, in_process: true })}\n`,
    );
  };
  return { world, called };
};

const json = (reply: Reply): unknown => reply.json;

/**
 * `{ call, ran, answer?, keep?, record?, lock?, hold?, idle? }`, or a list of them (omo-stand-in.ts):
 * the call it names runs in the relay or not (`ran`), then answers `answer` as its typed result, the
 * result it ran to (`keep`), or rejects when there is neither (an answer lost). After the call,
 * `record` (a file) holds its args and the result it ran to, `lock` (a folder) is made read-only,
 * and with `hold` the answer waits for that file (`<hold>.held` says it waits); a hold file that
 * reads `lost` (published whole: it is read once it exists) loses the answer then, as one that never comes does at HOLD_MS. On `list`, `idle`
 * is touched once no session runs, and `replace` (`{ text, done }`), once, interrupts the session
 * and sends it `text` from elsewhere before anything is listed, then touches `done`. `@<file>` names a file holding it, read at each call, so a test
 * may set it after the client was made.
 */
export const STAND_IN_ENV = "FAKE_OMO_SDK_STAND_IN";

const HOLD_MS = 45_000;

const standIn = (env: Readonly<Record<string, string | undefined>>, call: string) => {
  const named = env[STAND_IN_ENV];
  const file = named?.startsWith("@") ? named.slice(1) : undefined;
  const raw =
    file === undefined ? named : existsSync(file) ? readFileSync(file, "utf8") : undefined;
  const parsed: unknown = raw === undefined ? undefined : JSON.parse(raw);
  const entry = (Array.isArray(parsed) ? parsed : [parsed]).find(
    (each: unknown) => isRecord(each) && each["call"] === call,
  );
  if (!isRecord(entry)) return undefined;
  return {
    ran: entry["ran"] === true,
    keep: entry["keep"] === true,
    answer: asText(entry["answer"]),
    record: asText(entry["record"]),
    lock: asText(entry["lock"]),
    hold: asText(entry["hold"]),
    idle: asText(entry["idle"]),
    replace: isRecord(entry["replace"]) ? entry["replace"] : undefined,
  };
};

// The stand-in's answer in place of what `act` would answer, after running it when it `ran`.
const answered = async (
  env: Readonly<Record<string, string | undefined>>,
  call: string,
  args: Args,
  act: () => unknown,
): Promise<unknown> => {
  const stood = standIn(env, call);
  if (stood === undefined) return act();
  const result: unknown = stood.ran ? await act() : undefined;
  if (stood.record !== undefined) writeFileSync(stood.record, JSON.stringify({ args, result }));
  if (stood.lock !== undefined) chmodSync(stood.lock, 0o555);
  if (stood.hold !== undefined) {
    writeFileSync(`${stood.hold}.held`, "");
    if (!(await waitForFile(stood.hold, HOLD_MS))) throw new Error(`${stood.hold} never came`);
    if (readFileSync(stood.hold, "utf8") === "lost") throw new Error(`the ${call} answer was lost`);
  }
  if (stood.keep) return result;
  if (stood.answer === undefined) throw new Error(`the ${call} answer was lost`);
  const parsed: unknown = JSON.parse(stood.answer);
  return parsed;
};

export const createThreadSdk = (options: Options) => {
  const { world, called } = worldOf(options);
  const env = options.env ?? {};
  const on =
    (method: string, act: (session: string, args: Args) => unknown) =>
    async (args: Args): Promise<unknown> => {
      called(method, args);
      const session = world.sessionOf(asText(args["thread"]) ?? "");
      return typeof session === "string" ? act(session, args) : json(session);
    };
  return {
    create: async (args: Args): Promise<unknown> => {
      called("create", args);
      return json(world.open(asText(args["device"]) ?? "", asText(args["cwd"]) ?? ""));
    },
    send: on("send", async (session, args) => {
      const steer = args["mode"] === "steer";
      const argv = ["send", asText(args["thread"]) ?? "", "--mode", asText(args["mode"]) ?? ""];
      const key = asText(args["idempotency_key"]);
      const text = asText(args["text"]) ?? "";
      return answered(env, steer ? "steer" : "send", args, async () =>
        json(await world.send(session, text, steer, argv, key)),
      );
    }),
    // threads.messages (omo PR 15924): what the omo SDK stand-in answers once that call ships.
    messages: on("messages", async (session) => json(await world.read(session, {}, "messages"))),
    read: on("read", async (session, args) => {
      const after = asText(args["after"]);
      const cursor = asText(args["cursor"]);
      return json(
        await world.read(session, {
          ...(after === undefined ? {} : { after }),
          ...(cursor === undefined ? {} : { cursor }),
        }),
      );
    }),
    interrupt: on("interrupt", (session, args) =>
      answered(env, "interrupt", args, () => json(world.interrupt(session))),
    ),
    close: on("close", (session, args) =>
      answered(env, "close", args, () => json(world.close(session))),
    ),
    set_model: on("set_model", (_session, args) =>
      answered(env, "set_model", args, () => json(world.model())),
    ),
    list: async (args: Args): Promise<unknown> => {
      called("list", args);
      const stood = standIn(env, "list");
      const replace = stood?.replace;
      const done = asText(replace?.["done"]);
      if (replace !== undefined && done !== undefined && !existsSync(done)) {
        // The sessions as their files name them: a listing would wait out a held turn.
        const held = world.threads();
        for (const thread of held) {
          world.interrupt(thread);
          await world.send(thread, asText(replace["text"]) ?? "", false, ["replace"]);
        }
        // A listing before any session (the roster's) has nothing to replace yet.
        if (held.length > 0) writeFileSync(done, "");
      }
      const listed = await world.sessions("");
      const idle = stood?.idle;
      if (idle !== undefined && listed.every((session) => !session.running))
        writeFileSync(idle, "");
      const threads = listed.map(({ thread, device, running }) => ({
        thread,
        device: device["id"],
        state: running ? "running" : "idle",
      }));
      const devices = world.devices().map((row: Json) => ({
        device: row["id"],
        name: row["name"],
        online: row["online"] === true,
        this_device: row["self"] === true,
      }));
      return { kind: "ok", scope: "all", threads, devices };
    },
    dispose: async (): Promise<void> => undefined,
  };
};

// The release omo's SDK names, as the shipped one does.
export const SDK_VERSION = "5.1.83";

export const createOmoSdk = (options: Options) => {
  const { world, called } = worldOf(options);
  return {
    devices: {
      list: async (): Promise<unknown> => {
        called("devices.list", {});
        const value = world.devices().map((row: Json) => ({
          id: row["id"],
          name: row["name"],
          ...(isRecord(row) && typeof row["platform"] === "string"
            ? { platform: row["platform"] }
            : {}),
          current: row["self"] === true,
        }));
        return { kind: "ok", value };
      },
    },
    close: (): void => undefined,
  };
};

/** `runtime` laid out as omo's plugin/runtime, whose two SDKs are these stand-ins. */
export const omoRuntime = (runtime: string): string => {
  const source = JSON.stringify(join(import.meta.dir, "fake-omo-sdk.ts"));
  for (const sdk of ["thread-sdk", "omo-sdk"]) {
    mkdirSync(join(runtime, sdk), { recursive: true });
    writeFileSync(join(runtime, sdk, "sdk.js"), `export * from ${source};\n`);
  }
  return runtime;
};
