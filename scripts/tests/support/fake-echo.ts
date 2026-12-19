#!/usr/bin/env bun
import { appendFileSync } from "node:fs";
import { APPROVAL_KINDS } from "../../src/driver-kit/approvals.ts";
import {
  BAD_JSON_ANSWER,
  FAIL_TEXT,
  holdReply,
  holdTurn,
  KIT_ENV,
  KIT_USAGE,
  modesOf,
  recordFact,
  recordLaunch,
  startOf,
  TWO_JSON_ANSWER,
} from "../../src/conformance/protocol.ts";
import { writeEscaped } from "./escape-shapes.ts";

// A stand-in harness at the process boundary, speaking a trivial print wire (one process per
// turn) and a trivial rpc wire (one process, prompts on stdin). It follows the conformance
// protocol in src/conformance/protocol.ts. Two switches of its own, each keeping a second
// process in the group, recorded as a `spawned` line in the record file: FAKE_ECHO_STUBBORN
// ("1": ignore SIGINT and the abort frame) and FAKE_ECHO_HELPER ("1": the helper ignores
// SIGINT while the harness itself ends on SIGINT or on the abort frame).
const [mode, ...args] = process.argv.slice(2);
const env = process.env;
const modes = modesOf(env);

const flag = (name: string): string | undefined => {
  const at = args.indexOf(name);
  return at === -1 ? undefined : args[at + 1];
};

const emit = (frame: object): void => {
  process.stdout.write(`${JSON.stringify(frame)}\n`);
};

// `env-hash NAME...` answers with the sha256 of each variable as this harness sees it, so a test
// can tell a value arrived without the value appearing anywhere.
const envHash = (message: string): string | undefined => {
  const names = /^env-hash ([\w ]+)$/.exec(message.trim())?.[1]?.split(" ");
  if (names === undefined) return undefined;
  const hash = (value: string | undefined): string =>
    value === undefined ? "missing" : new Bun.CryptoHasher("sha256").update(value).digest("hex");
  return names.map((name) => hash(env[name])).join(" ");
};

// `warn-env NAME` makes a runtime-style warning on stderr that quotes NAME's value, as Node does
// for a certificate file it cannot load, without the harness ever printing its environment.
const warnEnv = (message: string): void => {
  const name = /^warn-env (\w+)$/.exec(message.trim())?.[1];
  if (name !== undefined)
    process.stderr.write(
      `Warning: Ignoring extra certs from \`${env[name] ?? ""}\`, load failed\n`,
    );
};

// `say-env NAME` answers with a status line that quotes NAME's value, as a harness that reports
// its settings in its normal output would: the value is in the child's stdout frames.
const sayEnv = (message: string): string | undefined => {
  const name = /^say-env (\w+)$/.exec(message.trim())?.[1];
  return name === undefined ? undefined : `settings: ${env[name] ?? ""}`;
};

// `leak SHAPE NAME` writes NAME's value into the child's own output in one shape, as a harness
// reporting its settings might, while its answer never carries it: `text` a plain diagnostic
// line (a value with a newline spans two), `number` a JSON number, `key` a JSON key, `escaped` a
// JSON string with every character a \uXXXX escape in upper case, `stderr` a diagnostic on
// stderr.
const diagnostic = (message: string): string | undefined => {
  const [, shape, name, tag] = /^sample (\w+) (\w+) (t\d+)$/.exec(message.trim()) ?? [];
  if (shape === undefined || name === undefined || tag === undefined) return undefined;
  const value = env[name] ?? "";
  process.stdout.write(`${tag} stdout: ${value}\n`);
  process.stderr.write(`${tag} stderr: ${value}\n`);
  if (writeEscaped(shape, tag, value)) return `${tag} answer: ${value}`;
  const data = shape === "number" ? Number(value) : shape === "key" ? { [value]: true } : value;
  const line = JSON.stringify({ type: "sample", tag, data });
  if (shape === "escaped") {
    const escaped = value
      .split("")
      .map((char) => `\\u${char.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")}`)
      .join("");
    process.stdout.write(`${line.replace(value, escaped)}\n`);
  } else process.stdout.write(`${line}\n`);
  return `${tag} answer: ${value}`;
};

// `session-env NAME` renames this turn's session to NAME's value (a later session frame), as a
// harness whose session id happened to equal a credential would.
const sessionEnv = (message: string): string | undefined => {
  const name = /^session-env (\w+)$/.exec(message.trim())?.[1];
  return name === undefined ? undefined : env[name];
};

const answer = (message: string): string => {
  warnEnv(message);
  const sample = diagnostic(message);
  if (sample !== undefined) return sample;
  const renamed = sessionEnv(message);
  if (renamed !== undefined) {
    emit({ type: "session", id: renamed });
    return "renamed";
  }
  const said = sayEnv(message);
  if (said !== undefined) return said;
  if (modes.has("two_json")) return TWO_JSON_ANSWER;
  if (modes.has("bad_json")) return BAD_JSON_ANSWER;
  const hash = envHash(message);
  return hash === undefined ? `echo: ${message}` : `echo: ${hash}`;
};

// `fork <source>` copies a session and names the copy; it is no harness launch. FAKE_ECHO_FORK_NAME
// names a variable whose value names the copy instead, as a harness naming it after a setting.
if (mode === "fork") {
  const [source = ""] = args;
  const named = env["FAKE_ECHO_FORK_NAME"];
  const copy =
    (named === undefined ? undefined : env[named]) ?? `${source}-fork-${crypto.randomUUID()}`;
  recordFact(env, { kind: "fork", source, copy });
  process.stdout.write(copy);
  process.exit(0);
}
// ECHO_SURFACE names the surface a driver launched this process for.
recordLaunch(env, process.argv.slice(2), env["ECHO_SURFACE"]);
if (modes.has("fail")) {
  process.stderr.write(FAIL_TEXT);
  process.exit(3);
}
const session = flag("--resume") ?? crypto.randomUUID();
const stubborn = env["FAKE_ECHO_STUBBORN"] === "1";
const helped = env["FAKE_ECHO_HELPER"] === "1";
if (stubborn) process.on("SIGINT", () => undefined);
if (stubborn || helped) {
  // Not detached, so it shares this process's group and only a group kill ends it.
  const argv = helped ? ["sh", "-c", 'trap "" INT; exec sleep 600'] : ["sleep", "600"];
  const sleeper = Bun.spawn(argv, {
    env: { PATH: env["PATH"] ?? "/usr/bin:/bin" },
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
  });
  const record = env[KIT_ENV.record];
  if (record !== undefined) {
    const spawned = { pid: sleeper.pid, kind: "spawned", started_at: startOf(sleeper.pid) };
    appendFileSync(record, `${JSON.stringify(spawned)}\n`);
  }
}

if (mode === "print") {
  const prompt = await Bun.stdin.text();
  recordFact(env, { kind: "stdin", text: prompt });
  emit({ type: "session", id: session });
  await holdTurn(env, new Promise<void>(() => undefined));
  emit({ type: "text", text: answer(prompt) });
  emit({ type: "done", usage: KIT_USAGE });
} else if (mode === "rpc") {
  type Turn = {
    readonly id: string;
    readonly steers: string[];
    readonly abort: () => void;
    aborted: boolean;
  };
  let active: Turn | undefined;
  // The sample tag of each prompt, in the order prompts came: a turn's finish query (stats) may
  // come after the next prompt, so each query takes the oldest tag left, never the latest.
  const sampleTags: (string | undefined)[] = [];
  const approvals = new Map<string, (decision: string) => void>();
  // In approve mode each kind is asked in turn and the turn waits for its answer.
  const ask = async (id: string): Promise<void> => {
    for (const kind of APPROVAL_KINDS) {
      const reply = Promise.withResolvers<string>();
      approvals.set(`${id}-${kind}`, reply.resolve);
      // With FAKE_ECHO_COMMAND set, a command approval names the command and folder it would run.
      const command = kind === "command" ? env["FAKE_ECHO_COMMAND"] : undefined;
      emit({
        type: "approval",
        id: `${id}-${kind}`,
        kind,
        ...(command === undefined ? {} : { command, cwd: env["FAKE_ECHO_CWD"] ?? "/work" }),
      });
      recordFact(env, { kind: "approval", request: kind, decision: await reply.promise });
    }
  };
  const run = async (id: string, message: string): Promise<void> => {
    const { promise, resolve } = Promise.withResolvers<void>();
    const turn: Turn = { id, steers: [], abort: resolve, aborted: false };
    active = turn;
    sampleTags.push(/^sample \w+ \w+ (t\d+)$/.exec(message)?.[1]);
    emit({ type: "ack", id });
    emit({ type: "session", id: session });
    if (modes.has("approve")) await ask(id);
    await holdTurn(env, promise);
    const steered = turn.steers.map((text) => ` steer: ${text}`).join("");
    if (!turn.aborted) emit({ type: "text", id, text: `${answer(message)}${steered}` });
    active = undefined;
    emit({ type: "settled", id, aborted: turn.aborted });
  };
  recordFact(env, { kind: "ready" });
  emit({ type: "ready" });
  for await (const line of console) {
    if (line.trim() === "") continue;
    recordFact(env, { kind: "stdin", text: line });
    const frame: unknown = JSON.parse(line);
    if (typeof frame !== "object" || frame === null) continue;
    const field = (name: string): string => {
      const value: unknown = Reflect.get(frame, name);
      return typeof value === "string" ? value : "";
    };
    const id = field("id");
    switch (field("type")) {
      case "prompt":
        if (Reflect.has(frame, "model")) {
          recordFact(env, {
            kind: "settings",
            model: field("model"),
            reasoning: field("reasoning"),
          });
        }
        void run(id, field("message"));
        break;
      case "steer": {
        const applied = active !== undefined && !modes.has("ignore_steer");
        if (applied) active?.steers.push(field("message"));
        emit({ type: "steer_ack", id, applied });
        break;
      }
      case "abort":
        if (helped) process.exit(0);
        if (active !== undefined && !stubborn) {
          active.aborted = true;
          active.abort();
        }
        break;
      case "approval_reply":
        approvals.get(id)?.(field("decision"));
        break;
      case "get_state":
        emit({ type: "state", id, session });
        break;
      case "stats": {
        const sampleTag = sampleTags.shift();
        if (sampleTag !== undefined) {
          await holdReply({
            ...env,
            [KIT_ENV.mode]: "hold_reply",
            [KIT_ENV.hold]: `${env[KIT_ENV.hold]}.${sampleTag}`,
          });
        }
        await holdReply(env);
        emit({ type: "stats", id, usage: KIT_USAGE });
        break;
      }
      default:
        emit({ type: "error", text: `unknown frame ${line}` });
    }
  }
} else {
  process.stderr.write(`usage: fake-echo.ts print|rpc [flags]\n`);
  process.exit(2);
}
