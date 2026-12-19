// The conformance protocol: how a fake harness binary cooperates with the kit. The kit judges a
// driver only from what the binary recorded and what the SDK returned, so every fake (the echo
// fake and each later driver's fake) follows these rules.
//
// Environment the kit sets for the binary. The names avoid the OMO_, PI_ and SENPI_ prefixes,
// which some drivers scrub from the child environment.
//
//   HARNESS_KIT_RECORD  A file. The fake appends one JSON line per fact, each with its own `pid`:
//                       {"pid","kind":"launch","argv":[arguments after the binary],"env_keys":[names],
//                         "started_at"} once, when the process starts (`started_at` as
//                         `ps -o lstart=` prints it, so the kit ends only processes it proves
//                         are this fake);
//                       {"pid","kind":"stdin","text"} for the whole input of a one-turn process,
//                         or for each input line of a long-lived one, when it reads it;
//                       {"pid","kind":"ready"} right before a long-lived harness writes its ready
//                         signal (a one-turn harness has none and records none);
//                       {"pid","kind":"approval","request","decision"} for each answer to an
//                         approval request in `approve` mode, `request` one of the approval kinds
//                         and `decision` "allow" or "decline" as the harness read it, with
//                         `no_allow_form: true` when the harness has no way to allow that kind;
//                       {"pid","kind":"query"} for each request a long-lived harness receives
//                         after its settled turn (a finish query), when it receives it;
//                       {"pid","kind":"settings","model","reasoning"} for each prompt a harness
//                         that applies settings to a live conversation runs, with the model and
//                         reasoning level that prompt actually ran with ("" when none);
//                       {"pid","kind":"resume","session"} when a client that reconnected collects
//                         the turn of session `session` from the server (a shared server's
//                         thread/resume and turn list), not by sending its prompt again;
//                       {"pid","kind":"fork","source","copy"} when it copies the session `source`
//                         into the new session `copy` (the record a fork hook leaves);
//                       {"pid","kind":"probe","started_at"} once, from a process started only to read a model
//                         list or the sign-in, which writes no "launch" fact. A launch fact is
//                         written per conversation, when its first prompt or resume arrives.
//   HARNESS_KIT_MODE    A comma-separated set of modes, empty or "ok" for a plain answer:
//                       fail          the harness reports FAIL_TEXT as a failure on its own wire
//                                     (an error frame, or stderr and a nonzero exit) and ends;
//                       hold          the harness reports its session first, then writes the
//                                     file `<HARNESS_KIT_HOLD>.held` and holds every turn until
//                                     the file HARNESS_KIT_HOLD exists, or until it is
//                                     interrupted (signal or abort frame);
//                       two_json      the answer is TWO_JSON_ANSWER; a harness with native
//                                     structured output reports LAST_BLOCK as that output;
//                       bad_json      the answer is BAD_JSON_ANSWER; a native harness reports
//                                     the schema failure as an error;
//                       ignore_steer  a long-lived harness declines every steer;
//                       hold_reply    a long-lived harness writes `<HARNESS_KIT_HOLD>.reply-held`
//                                     before it answers any query that follows its settled
//                                     turn, and answers once HARNESS_KIT_HOLD exists;
//                       approve       a harness that can ask for approval raises one request of
//                                     each kind (command, file_change, permission, question,
//                                     other) during the turn, waits for each answer, records it,
//                                     and then answers as usual.
//   HARNESS_KIT_HOLD    The release file of `hold` and `hold_reply`.
//   HARNESS_KIT_PROTOCOL  The absolute path of this module, so a stand-in kept anywhere imports it
//                       (`await import(process.env.HARNESS_KIT_PROTOCOL)`): the kit gives the
//                       binary a HOME of its own, so no path spelled from HOME reaches it.
// Every answer reports KIT_USAGE as its token counts.
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { Env } from "../driver-kit/contract.ts";
import { isRecord } from "../core/disk/files.ts";
import { watchPaths } from "../core/disk/tail.ts";

export const KIT_ENV = {
  record: "HARNESS_KIT_RECORD",
  mode: "HARNESS_KIT_MODE",
  hold: "HARNESS_KIT_HOLD",
  protocol: "HARNESS_KIT_PROTOCOL",
} as const;

export const MODES = [
  "ok",
  "fail",
  "hold",
  "two_json",
  "bad_json",
  "ignore_steer",
  "hold_reply",
  "approve",
] as const;
export type Mode = (typeof MODES)[number];

export const FAIL_TEXT = "the harness failed on purpose for the conformance kit";
export const LAST_BLOCK = { block: 2 } as const;
export const TWO_JSON_ANSWER = '```json\n{"block":1}\n```\nthen\n```json\n{"block":2}\n```\n';
export const BAD_JSON_ANSWER = '```json\n{"block":1}\n```\nthen\n```json\n{"block":\n```\n';
export const KIT_USAGE = {
  input_tokens: 10,
  output_tokens: 5,
  thinking_tokens: 0,
  cache_read_tokens: 0,
  total_tokens: 15,
} as const;

export const modesOf = (env: Env): ReadonlySet<Mode> =>
  new Set(
    (env[KIT_ENV.mode] ?? "")
      .split(",")
      .flatMap((name) => MODES.filter((mode) => mode === name.trim())),
  );

export type Fact =
  | {
      readonly pid: number;
      readonly kind: "launch";
      readonly argv: readonly string[];
      readonly env_keys: readonly string[];
      /** The session a FAP launch resumes, which FAP hands over in the environment, not on argv. */
      readonly session_env: readonly string[];
      /** The surface this launch runs, as the fake knows it (C16 requires it on a surface run). */
      readonly surface?: string;
      readonly started_at?: string;
      /**
       * The harness answered inside the runner (an in-process SDK): no process of its own was
       * started, so there is none to end or to find left running.
       */
      readonly in_process?: true;
    }
  | { readonly pid: number; readonly kind: "stdin"; readonly text: string }
  | { readonly pid: number; readonly kind: "ready" }
  | {
      readonly pid: number;
      readonly kind: "approval";
      readonly request: string;
      readonly decision: string;
      readonly no_allow_form?: true;
    }
  | { readonly pid: number; readonly kind: "query" }
  | { readonly pid: number; readonly kind: "probe"; readonly started_at?: string }
  | { readonly pid: number; readonly kind: "fork"; readonly source: string; readonly copy: string }
  | { readonly pid: number; readonly kind: "resume"; readonly session: string }
  | {
      readonly pid: number;
      readonly kind: "settings";
      readonly model: string;
      readonly reasoning: string;
      /** The harness's own id of the turn these settings started, with its prompt, when told. */
      readonly turn?: string;
      readonly prompt?: string;
    };

type WithoutPid<T> = T extends Fact ? Omit<T, "pid"> : never;
type Body = WithoutPid<Fact>;

const texts = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];

const parseFact = (line: string): Fact | undefined => {
  const json: unknown = JSON.parse(line);
  if (!isRecord(json) || typeof json["pid"] !== "number") return undefined;
  const pid = json["pid"];
  switch (json["kind"]) {
    case "launch": {
      const started_at = json["started_at"];
      return {
        pid,
        kind: "launch",
        argv: texts(json["argv"]),
        env_keys: texts(json["env_keys"]),
        session_env: texts(json["session_env"]),
        // Only a truly absent surface means the driver's legacy one; a present field that is no
        // name (null, a number) is a failed fact, not a silent legacy launch.
        ...(json["surface"] === undefined
          ? {}
          : {
              surface:
                typeof json["surface"] === "string"
                  ? json["surface"]
                  : JSON.stringify(json["surface"]),
            }),
        ...(typeof started_at === "string" ? { started_at } : {}),
        ...(json["in_process"] === true ? { in_process: true } : {}),
      };
    }
    case "stdin":
      return { pid, kind: "stdin", text: typeof json["text"] === "string" ? json["text"] : "" };
    case "ready":
      return { pid, kind: "ready" };
    case "query":
      return { pid, kind: "query" };
    case "settings": {
      const { model, reasoning, turn, prompt } = json;
      if (typeof model !== "string" || typeof reasoning !== "string") return undefined;
      return {
        pid,
        kind: "settings",
        model,
        reasoning,
        ...(typeof turn === "string" ? { turn } : {}),
        ...(typeof prompt === "string" ? { prompt } : {}),
      };
    }
    case "resume":
      return typeof json["session"] === "string"
        ? { pid, kind: "resume", session: json["session"] }
        : undefined;
    case "fork": {
      const { source, copy } = json;
      return typeof source === "string" && typeof copy === "string"
        ? { pid, kind: "fork", source, copy }
        : undefined;
    }
    case "probe": {
      const started_at = json["started_at"];
      return { pid, kind: "probe", ...(typeof started_at === "string" ? { started_at } : {}) };
    }
    case "approval": {
      const { request, decision } = json;
      return typeof request === "string" && typeof decision === "string"
        ? {
            pid,
            kind: "approval",
            request,
            decision,
            ...(json["no_allow_form"] === true ? { no_allow_form: true } : {}),
          }
        : undefined;
    }
    default:
      return undefined;
  }
};

/**
 * What a writer finished of a file it appends to while it is read: a last line without its newline
 * is still being written, so it is left for the next read.
 */
export const finishedPart = (text: string): string => text.slice(0, text.lastIndexOf("\n") + 1);

/** The facts in the order the binary recorded them; lines of other kinds are skipped. */
export const parseFacts = (text: string): Fact[] =>
  text
    .split("\n")
    .filter((line) => line !== "")
    .flatMap((line) => parseFact(line) ?? []);

/** For a fake: appends one fact for this process, when the kit asked for a record. */
export const recordFact = (env: Env, fact: Body): void => {
  const file = env[KIT_ENV.record];
  if (file !== undefined)
    appendFileSync(file, `${JSON.stringify({ pid: process.pid, ...fact })}\n`);
};

/** For a fake: the start time `ps` reports for a pid, in the form the core still reads. */
export const startOf = (pid: number): string | undefined => {
  const ps = Bun.spawnSync(["ps", "-o", "lstart=", "-p", String(pid)], {
    env: { PATH: process.env["PATH"] ?? "/bin:/usr/bin", LC_ALL: "C" },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
  });
  const started = ps.stdout.toString().trim();
  return ps.exitCode === 0 && started !== "" ? started : undefined;
};

/** For a fake: the launch fact, with the names of its environment and never their values. */
export const recordLaunch = (env: Env, argv: readonly string[], surface?: string): void => {
  const started_at = startOf(process.pid);
  recordFact(env, {
    kind: "launch",
    argv,
    env_keys: Object.keys(env).sort(),
    session_env: [env["FAP_SESSION"], env["FAP_SESSION_FILE"]].filter(
      (value) => value !== undefined,
    ),
    ...(started_at === undefined ? {} : { started_at }),
    ...(surface === undefined ? {} : { surface }),
  });
};

export const heldFile = (hold: string): string => `${hold}.held`;
export const replyHeldFile = (hold: string): string => `${hold}.reply-held`;

// Watched with the core's rescan (tail.ts): a watch event the system drops (a full inotify queue
// while a whole suite writes files) delays the release by one rescan, never holds it for good.
const released = async (hold: string, marker: string, cancel: Promise<void>): Promise<void> => {
  writeFileSync(marker, String(process.pid));
  const changes = watchPaths([dirname(hold)]);
  const state = { canceled: false };
  void cancel.then(() => {
    state.canceled = true;
    changes.poke();
  });
  try {
    while (!state.canceled && !existsSync(hold)) await changes.next();
  } finally {
    changes.close();
  }
};

/**
 * For a fake in `hold` mode: resolves once the release file exists or `cancel` resolves, and
 * at once in any other mode. The `.held` file tells the kit the turn is held.
 */
export const holdTurn = (env: Env, cancel: Promise<void>): Promise<void> => {
  const hold = env[KIT_ENV.hold];
  if (!modesOf(env).has("hold") || hold === undefined || existsSync(hold)) {
    return Promise.resolve();
  }
  return released(hold, heldFile(hold), cancel);
};

/**
 * For a long-lived fake in `hold_reply` mode: resolves once the release file exists, and at once
 * in any other mode. The `.reply-held` file tells the kit a reply is held.
 */
export const holdReply = (env: Env): Promise<void> => {
  const hold = env[KIT_ENV.hold];
  if (!modesOf(env).has("hold_reply") || hold === undefined || existsSync(hold)) {
    return Promise.resolve();
  }
  return released(hold, replyHeldFile(hold), new Promise<void>(() => undefined));
};
