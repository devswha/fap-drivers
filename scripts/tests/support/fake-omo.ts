#!/usr/bin/env bun
import {
  appendFileSync,
  existsSync,
  readdirSync,
  readFileSync,
  watch,
  writeFileSync,
  writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import {
  BAD_JSON_ANSWER,
  FAIL_TEXT,
  heldFile,
  KIT_ENV,
  modesOf,
  recordFact,
  recordLaunch,
  TWO_JSON_ANSWER,
} from "../../src/conformance/protocol.ts";
import { isRecord, type Json } from "../../src/core/files.ts";

// A stand-in for `omo` at the process boundary, answering `remote open|send|sessions|model|
// interrupt|close|devices` and `thread read` from the recorded relay wire. The remote sessions
// live in files beside the kit's record file, one per thread. It follows the conformance
// protocol: a `send` is the process that hands a message to a session, so it records the
// launch (its real argv, message included) and the message as its input; every invocation is
// also recorded as a `call` fact, which the kit skips. In `hold` mode a send holds its session
// and a `sessions` read waits until the release file exists or the session is interrupted.
// A file `fake-relay-offline` beside the record lists device ids reported offline.
// FAKE_RELAY_LAG=<n>: a send leaves the session idle and its exchange reaches the transcript only
// after n more `thread read` calls, as a queued delivery does. FAKE_RELAY_ECHO=1: each answer
// names its message. FAKE_RELAY_HOLD_READ=<file>: every
// `thread read` creates <file>.held and answers only once <file> exists.
const WIRE = join(import.meta.dir, "..", "fixtures", "wire");
const RECORDED_ID = "00000000-0000-4000-8000-000000000001";

const env = process.env;
const args = process.argv.slice(2);
const modes = modesOf(env);
const record = env[KIT_ENV.record];
if (record === undefined) {
  process.stderr.write(`${KIT_ENV.record} is not set\n`);
  process.exit(2);
}
const dir = dirname(record);
const hold = env[KIT_ENV.hold];

type Session = {
  readonly device: string;
  readonly running: number;
  readonly held: boolean;
  readonly interrupted: boolean;
  readonly items: readonly Json[];
  readonly pending: readonly Json[];
  readonly lag: number;
};

const fixture = (name: string): Json => {
  const json: unknown = JSON.parse(readFileSync(join(WIRE, `relay-${name}.json`), "utf8"));
  return isRecord(json) ? json : {};
};
const listOf = (value: unknown): Json[] => (Array.isArray(value) ? value.filter(isRecord) : []);
const recordedItems = listOf(fixture("read")["items"]);

const sessionFile = (thread: string): string => join(dir, `fake-relay-${thread}.json`);
const load = (thread: string): Session | undefined => {
  if (!existsSync(sessionFile(thread))) return undefined;
  const json: unknown = JSON.parse(readFileSync(sessionFile(thread), "utf8"));
  if (!isRecord(json)) return undefined;
  return {
    device: typeof json["device"] === "string" ? json["device"] : "",
    running: typeof json["running"] === "number" ? json["running"] : 0,
    held: json["held"] === true,
    interrupted: json["interrupted"] === true,
    items: listOf(json["items"]),
    pending: listOf(json["pending"]),
    lag: typeof json["lag"] === "number" ? json["lag"] : 0,
  };
};
const save = (thread: string, session: Session): void => {
  writeFileSync(sessionFile(thread), JSON.stringify(session));
};
const threads = (): string[] =>
  readdirSync(dir).flatMap((name) => /^fake-relay-(.+)\.json$/.exec(name)?.[1] ?? []);

const print = (json: unknown, code = 0): never => {
  // Written synchronously: an exit right after a buffered write can drop the answer.
  writeSync(1, `${JSON.stringify(json, null, 2)}\n`);
  process.exit(code);
};
const refuse = (reason: string, code = "refused"): never =>
  print({ kind: "error", error: { code, message: reason, details: { reason } } }, 3);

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
const parts = (text: string, extra: Json = {}): string =>
  JSON.stringify([{ text, type: "text", ...extra }]);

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

const open = (device: string, project: string): never => {
  const thread = threads().length === 0 ? RECORDED_ID : crypto.randomUUID();
  const items = recordedItems.slice(0, 1);
  save(thread, { device, running: 0, held: false, interrupted: false, items, pending: [], lag: 0 });
  return print({ ...fixture("open"), thread, device, cwd: project });
};

const send = (thread: string, text: string, steer: boolean): never => {
  recordLaunch(env, args);
  recordFact(env, { kind: "stdin", text });
  const session = load(thread);
  if (session === undefined) return refuse(`no session ${thread}`);
  if (modes.has("fail") && !steer) return refuse(FAIL_TEXT);
  // omo declines a steer it does not take with not_steerable, before taking it.
  if (steer && modes.has("ignore_steer")) {
    return refuse("the session declined the steer", "not_steerable");
  }
  const held = !steer && modes.has("hold") && hold !== undefined && !existsSync(hold);
  const lag = steer ? 0 : Number(env["FAKE_RELAY_LAG"] ?? "0");
  if (lag > 0) {
    save(thread, { ...session, pending: exchange(text), lag, running: 0, interrupted: false });
    return print({ ...fixture("send-nowait"), thread, device: session.device });
  }
  const items = [...session.items, ...exchange(text)];
  save(thread, { ...session, items, running: 1, held: session.held || held, interrupted: false });
  if (held) writeFileSync(heldFile(hold), String(process.pid));
  return print({ ...fixture(steer ? "steer" : "send-nowait"), thread, device: session.device });
};

const released = (thread: string): boolean =>
  load(thread)?.held !== true ||
  load(thread)?.interrupted === true ||
  (hold !== undefined && existsSync(hold));

const waitReleased = (thread: string): Promise<void> =>
  new Promise((resolve) => {
    const folders = [...new Set([dir, ...(hold === undefined ? [] : [dirname(hold)])])];
    const watchers = folders.map((folder) => watch(folder, check));
    function check(): void {
      if (!released(thread)) return;
      for (const watcher of watchers) watcher.close();
      resolve();
    }
    check();
  });

const sessions = async (device: string): Promise<never> => {
  const rows: Json[] = [];
  for (const thread of threads()) {
    await waitReleased(thread);
    const session = load(thread);
    if (session === undefined) continue;
    const running = session.running > 0 && !session.interrupted;
    save(thread, { ...session, held: false, running: running ? session.running - 1 : 0 });
    const [row] = listOf(fixture(running ? "sessions-running" : "sessions-idle")["rows"]);
    const listed = devices().find((each) => each["id"] === device) ?? {};
    rows.push({ ...row, durable_id: thread, device: { ...listed, id: device } });
  }
  const [, other] = listOf(fixture("sessions-idle")["rows"]);
  return print({
    ...fixture("sessions-idle"),
    rows: [...rows, ...(other === undefined ? [] : [other])],
  });
};

const interrupt = (thread: string): never => {
  const session = load(thread);
  if (session !== undefined)
    save(thread, { ...session, interrupted: true, held: false, running: 0 });
  return print({ ...fixture("interrupt"), thread });
};

const holdRead = (): Promise<void> => {
  const release = env["FAKE_RELAY_HOLD_READ"];
  if (release === undefined || existsSync(release)) return Promise.resolve();
  writeFileSync(heldFile(release), String(process.pid));
  return new Promise((resolve) => {
    const watcher = watch(dirname(release), () => {
      if (!existsSync(release)) return;
      watcher.close();
      resolve();
    });
    if (existsSync(release)) {
      watcher.close();
      resolve();
    }
  });
};

const read = async (thread: string): Promise<never> => {
  await holdRead();
  const session = load(thread);
  if (session !== undefined && session.lag > 0) {
    const lag = session.lag - 1;
    const items = lag === 0 ? [...session.items, ...session.pending] : session.items;
    save(thread, { ...session, lag, items, pending: lag === 0 ? [] : session.pending });
  }
  const items = (load(thread)?.items ?? []).map((item, at) => ({ seq: at + 2, ...item }));
  return print({ ...fixture("read"), thread, items });
};

const flag = (name: string): string => {
  const at = args.indexOf(name);
  return at === -1 ? "" : (args[at + 1] ?? "");
};

appendFileSync(record, `${JSON.stringify({ pid: process.pid, kind: "call", argv: args })}\n`);
const [group, verb, target = "", text = ""] = args;
const command = `${group} ${verb}`;
if (command === "remote devices") print(devices());
if (command === "remote open") open(target, flag("--project"));
if (command === "remote send") send(target, text, args.includes("--steer"));
if (command === "remote sessions") await sessions(flag("--device"));
if (command === "remote interrupt") interrupt(target);
if (command === "remote close") print({ ...fixture("close"), thread: target });
if (command === "remote model") print(fixture("model-refused"), 3);
if (command === "thread read") await read(target);
process.stderr.write(`fake omo: unknown command ${args.join(" ")}\n`);
process.exit(2);
