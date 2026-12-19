import { appendFileSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  BAD_JSON_ANSWER,
  FAIL_TEXT,
  heldFile,
  holdReply,
  KIT_ENV,
  modesOf,
  recordFact,
  recordLaunch,
  TWO_JSON_ANSWER,
} from "../../src/conformance/protocol.ts";
import type { Env } from "../../src/driver-kit/contract.ts";
import {
  fixture,
  listOf,
  RECORDED_ID,
  WIRE,
  ok,
  parts,
  holdRead,
  messagesOf,
  readWindow,
  recordedItems,
  refusal,
  waitFor,
  type Reply,
} from "./fake-relay-wire.ts";
import { isRecord, type Json } from "../../src/core/disk/files.ts";
import { sessionStore, type Session } from "./fake-relay-sessions.ts";

// The account relay as the omo fakes see it: the sessions of its devices, one file each beside
// the kit's record file, answered from the recorded relay wire. The omo CLI stand-in
// (fake-omo.ts) and the omo SDK stand-in (fake-omo-sdk.ts) both answer from it, so both carry the
// same faults. A send records the launch and the message as its input, as the conformance
// protocol asks. Switches, from the environment the fake was given:
//   HARNESS_KIT_MODE / HARNESS_KIT_HOLD  the kit's modes; in `hold` a send holds its session and a
//                                        sessions read waits until the release file exists or
//                                        the session is interrupted;
//   fake-relay-offline (a file)          the device ids reported offline;
//   FAKE_RELAY_LAG=<n>                   a send leaves the session idle and its exchange reaches
//                                        the transcript only after n more reads (a queued delivery);
//   FAKE_RELAY_ECHO=1                    each answer names its message;
//   FAKE_RELAY_TAIL=<n>                  a read answers only the newest n items (a byte budget);
//   FAKE_RELAY_ITEM_IDS=1                items carry durable ids and a read takes `after`;
//   FAKE_RELAY_HOLD_READ=<file>          every read creates <file>.held, answers once <file> exists;
//   FAKE_RELAY_CUT=before|after          the first send writes fake-relay-cut.held and never
//                                        answers: before it is delivered, or after (a runner
//                                        killed mid-send).
// A send under an idempotency key the relay holds answers that delivery again, `deduplicated`,
// and delivers nothing; the same key with another message is an `idempotency_conflict`.

/** One session as a sessions read lists it. */
export type Listed = {
  readonly thread: string;
  readonly device: Json;
  readonly running: boolean;
};

/**
 * `inProcess`: the fake answers inside the runner (the SDK stand-in), so its launch facts are marked
 * `in_process` and carry no start time: the pid they name is the runner, no process of the fake's,
 * and the kit neither ends it nor counts it as a harness left running.
 */
export const relayWorld = (env: Env, inProcess = false) => {
  const record = env[KIT_ENV.record];
  if (record === undefined) throw new Error(`${KIT_ENV.record} is not set`);
  const dir = dirname(record);
  const hold = env[KIT_ENV.hold];
  const modes = modesOf(env);

  const { load, save, threads } = sessionStore(dir);

  // Outside the `fake-relay-*.json` names, which tests read as the sessions the relay holds.
  const keysFile = join(dir, "fake-idempotency-keys.json");
  const keys = (): Json => {
    if (!existsSync(keysFile)) return {};
    const json: unknown = JSON.parse(readFileSync(keysFile, "utf8"));
    return isRecord(json) ? json : {};
  };

  const offline = (): string[] => {
    const file = join(dir, "fake-relay-offline");
    return existsSync(file) ? readFileSync(file, "utf8").split(/\s+/) : [];
  };
  const devices = (): Json[] =>
    listOf(JSON.parse(readFileSync(join(WIRE, "relay-devices.json"), "utf8"))).map((device) => ({
      ...device,
      online: !offline().includes(String(device["id"])),
    }));

  const answer = (): string => {
    if (modes.has("two_json")) return TWO_JSON_ANSWER;
    if (modes.has("bad_json")) return BAD_JSON_ANSWER;
    return "pong";
  };
  // One exchange as the recorded transcript holds it: the user item, the tool calls the session
  // made, then the answer.
  const exchange = (text: string): Json[] => [
    { role: "user", content: parts(text) },
    ...recordedItems.slice(2, -1),
    {
      role: "assistant",
      content: parts(env["FAKE_RELAY_ECHO"] === "1" ? `echo: ${text}` : answer(), { index: 0 }),
    },
  ];

  const open = (device: string, project: string): Reply => {
    const thread = threads().length === 0 ? RECORDED_ID : crypto.randomUUID();
    const items = recordedItems.slice(0, 1);
    save(thread, {
      device,
      running: 0,
      held: false,
      interrupted: false,
      items,
      pending: [],
      lag: 0,
    });
    return ok({ ...fixture("open"), thread, device, cwd: project });
  };

  const cutFile = join(dir, "fake-relay-cut.held");
  const cutAt = (point: "before" | "after", steer: boolean): Promise<void> => {
    if (steer || env["FAKE_RELAY_CUT"] !== point || existsSync(cutFile)) return Promise.resolve();
    writeFileSync(cutFile, String(process.pid));
    return new Promise<void>(() => undefined);
  };

  const writeAtomic = (path: string, content: string): void => {
    const draft = `${path}.${process.pid}.tmp`;
    writeFileSync(draft, content);
    renameSync(draft, path);
  };

  const deliver = (
    thread: string,
    session: Session,
    text: string,
    steer: boolean,
  ): { readonly json: Json; readonly held: boolean } => {
    const held = !steer && modes.has("hold") && hold !== undefined && !existsSync(hold);
    const lag = steer ? 0 : Number(env["FAKE_RELAY_LAG"] ?? "0");
    const answered = {
      ...fixture(steer ? "steer" : "send-nowait"),
      thread,
      device: session.device,
    };
    if (lag > 0) {
      save(thread, { ...session, pending: exchange(text), lag, running: 0, interrupted: false });
      return { json: answered, held: false };
    }
    const items = [...session.items, ...exchange(text)];
    save(thread, { ...session, items, running: 1, held: session.held || held, interrupted: false });
    return { json: answered, held };
  };

  /** `argv` is what the launch fact records; `key` is the send's idempotency key, if any. */
  const send = async (
    thread: string,
    text: string,
    steer: boolean,
    argv: readonly string[],
    key?: string,
  ): Promise<Reply> => {
    const earlier = key === undefined ? undefined : keys()[key];
    if (isRecord(earlier)) {
      return earlier["thread"] === thread && earlier["text"] === text && isRecord(earlier["json"])
        ? ok({ ...earlier["json"], deduplicated: true })
        : refusal(
            "This idempotency key was already taken with another message.",
            "idempotency_conflict",
          );
    }
    // A send cut before its delivery never reached the session, so it records no input.
    await cutAt("before", steer);
    if (inProcess) {
      recordFact(env, {
        kind: "launch",
        argv,
        env_keys: Object.keys(env).sort(),
        session_env: [],
        in_process: true,
      });
    } else recordLaunch(env, argv);
    recordFact(env, { kind: "stdin", text });
    const session = load(thread);
    if (session === undefined) return refusal(`no session ${thread}`);
    if (modes.has("fail") && !steer) return refusal(FAIL_TEXT);
    // omo declines a steer it does not take with not_steerable, before taking it.
    if (steer && modes.has("ignore_steer")) {
      return refusal("the session declined the steer", "not_steerable");
    }
    const { json, held } = deliver(thread, session, text, steer);
    if (key !== undefined) {
      writeAtomic(keysFile, JSON.stringify({ ...keys(), [key]: { thread, text, json } }));
    }
    if (held && hold !== undefined) writeAtomic(heldFile(hold), String(process.pid));
    await cutAt("after", steer);
    return ok(json);
  };

  const released = (thread: string): boolean =>
    load(thread)?.held !== true ||
    load(thread)?.interrupted === true ||
    (hold !== undefined && existsSync(hold));

  /** Each session's state as one read of the device sees it; a running one runs one read less. */
  const sessions = async (device: string): Promise<Listed[]> => {
    const listed: Listed[] = [];
    for (const thread of threads()) {
      await waitFor([dir, ...(hold === undefined ? [] : [dirname(hold)])], () => released(thread));
      const session = load(thread);
      if (session === undefined) continue;
      const running = session.running > 0 && !session.interrupted;
      save(thread, { ...session, held: false, running: running ? session.running - 1 : 0 });
      const row = devices().find((each) => each["id"] === session.device) ?? {};
      if (device === "" || session.device === device) {
        listed.push({ thread, device: { ...row, id: session.device }, running });
      }
    }
    return listed;
  };

  const interrupt = (thread: string): Reply => {
    const session = load(thread);
    if (session !== undefined)
      save(thread, { ...session, interrupted: true, held: false, running: 0 });
    return ok({ ...fixture("interrupt"), thread });
  };

  // A transcript read is the finish query that follows a settled turn: in `hold_reply` it holds
  // until the kit releases it, as a long-lived harness's finish query does.
  const read = async (
    thread: string,
    options: Readonly<Record<string, string | undefined>> = {},
    call: "read" | "messages" = "read",
  ): Promise<Reply> => {
    // A read honours only what omo ships (READ_CAPABILITIES); threads.messages takes no option.
    const known = call === "read" ? ["after", "cursor"] : [];
    const unknown = Object.keys(options).filter((key) => !known.includes(key));
    if (unknown.length > 0) {
      return refusal(`Unknown option: ${unknown.join(", ")}.`, "invalid_arguments");
    }
    // Only a read after a delivered exchange is a finish query; the read a send takes its floor
    // from comes before any.
    if ((load(thread)?.items.length ?? 0) > 1) {
      await holdRead(env);
      await holdReply(env);
    }
    const session = load(thread);
    if (session !== undefined && session.lag > 0) {
      const lag = session.lag - 1;
      const items = lag === 0 ? [...session.items, ...session.pending] : session.items;
      save(thread, { ...session, lag, items, pending: lag === 0 ? [] : session.pending });
    }
    const all = load(thread)?.items ?? [];
    if (call === "messages") return messagesOf(env, thread, all);
    const { after, cursor } = options;
    return readWindow(env, thread, all, {
      ...(after === undefined ? {} : { after }),
      ...(cursor === undefined ? {} : { cursor }),
    });
  };

  /**
   * A session named as omo takes it, `<device>/<session>`, and only on the device that holds it:
   * a bare id, which omo looks up on every device of the account, fails the test that sent it.
   */
  const sessionOf = (address: string): string | Reply => {
    const slash = address.indexOf("/");
    if (slash === -1) {
      process.stderr.write(`fake omo: bare session id ${address}\n`);
      return refusal(`bare session id ${address}`);
    }
    const id = address.slice(slash + 1);
    const device = address.slice(0, slash);
    const held = load(id)?.device;
    if (held === undefined && !devices().some((row) => row["id"] === device)) {
      return {
        code: 3,
        json: {
          kind: "error",
          error: {
            code: "not_found",
            message: `No device ${device}.`,
            details: { kind: "device" },
          },
        },
      };
    }
    if (held !== undefined && held !== device) return refusal(`no session ${address}`, "not_found");
    return id;
  };

  /** Every call is recorded as a `call` fact, which the kit skips and the tests read. */
  const call = (argv: readonly string[]): void => {
    appendFileSync(record, `${JSON.stringify({ pid: process.pid, kind: "call", argv })}\n`);
  };

  return {
    dir,
    devices,
    open,
    send,
    sessions,
    interrupt,
    read,
    sessionOf,
    threads,
    call,
    close: (thread: string): Reply => ok({ ...fixture("close"), thread }),
    model: (): Reply => ({ code: 3, json: fixture("model-refused") }),
  };
};
