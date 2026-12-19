import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { endGroup } from "../core/process/group-ending.ts";
import { isRecord, waitForFile, type Json } from "../core/disk/files.ts";
import { isSameProcess } from "../core/process/lock.ts";
import type { Env } from "../driver-kit/contract.ts";
import type { FapSpec } from "../driver-kit/fap-spec.ts";
import type { Frame } from "../driver-kit/specs.ts";
import { openConnection, type Connection, type Served } from "../wire/acp/connection.ts";
import { readFrames } from "../wire/acp/jsonrpc.ts";
import { kitClient } from "./kit-client.ts";
import { finishedPart, heldFile, KIT_ENV, parseFacts } from "./protocol.ts";
import type { Transcript } from "./roundtrip-transcript.ts";
import { gone, WAIT_MS } from "./waits.ts";

// One clause's round trip (plan 5.8): a host of its own whose only harness is the ACP agent under
// test, attached by its spec file, and the agent face (`cli.ts acp`) in front of it, started as
// many times as the clause needs. The agent stand-in plays the transcript's side of the
// conversation and records what it read (the kit's `stdin` facts) and what it wrote
// (FAKE_ACP_SENT). Closing a trip ends each face, waits until no runner holds a thread, and names
// any agent process still running.

export type TripOptions = {
  readonly spec: FapSpec;
  /** The agent stand-in, which the spec's command is pointed at. */
  readonly binary: string;
  readonly transcript: Transcript;
  /** How the face is started: the argv `acp --harness <id>` follows, e.g. ["bun", "<cli.ts>"]. */
  readonly face: readonly string[];
  readonly dir: string;
  readonly env?: Env;
  /** More of the stand-in's FAKE_ACP configuration, such as its `script`. */
  readonly fake?: Json;
  /** The surface the face's sessions run on, `acp-v1` or `acp-v2`. */
  readonly surface?: string;
};

export type FaceChild = {
  readonly stdin: WritableStream<Uint8Array>;
  readonly stdout: ReadableStream<Uint8Array>;
  readonly exited: Promise<number>;
};

export type Client = {
  readonly connection: Connection;
  /** The `update` objects of every `session/update` this client received for `session`. */
  readonly updates: (session: string) => Json[];
  /** Resolves with the first update of `session`, past or to come, that `wanted` accepts. */
  readonly until: (session: string, wanted: (update: Json) => boolean) => Promise<Json>;
};

export type Trip = {
  readonly dir: string;
  readonly start: () => FaceChild;
  /** A client stand-in in front of a new face; `answer` serves what the face asks of it. */
  readonly client: (answer?: Served) => Client;
  /** Every frame the agent wrote, in order. */
  readonly sent: () => Frame[];
  /** Every frame the agent read, in order. */
  readonly read: () => Frame[];
  /** Holds the agent's next turn until `release`; resolves once the agent holds it. */
  readonly hold: () => Promise<boolean>;
  readonly release: () => void;
  /** The agent's own session behind a thread, and the thread's status, as the host reads them. */
  readonly agentSession: (thread: string) => Promise<string | undefined>;
  readonly status: (thread: string) => Promise<string | undefined>;
  /** Ends every face and answers what was left running, if anything. */
  readonly close: () => Promise<string | undefined>;
};

const present = (env: Env): Record<string, string> =>
  Object.fromEntries(
    Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );

const textOf = (file: string): string =>
  existsSync(file) ? finishedPart(readFileSync(file, "utf8")) : "";

const lines = (file: string): Frame[] =>
  textOf(file)
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line): unknown => JSON.parse(line))
    .filter(isRecord);

export const openTrip = (options: TripOptions): Trip => {
  const { dir, transcript, spec } = options;
  const drivers = join(dir, "drivers");
  mkdirSync(drivers, { recursive: true });
  writeFileSync(
    join(drivers, `${spec.id}.json`),
    JSON.stringify({ ...spec, command: [options.binary] }),
  );
  const record = join(dir, "agent.ndjson");
  const holdFile = join(dir, "go");
  writeFileSync(holdFile, "");
  const sentFile = join(dir, "sent.ndjson");
  const env = {
    ...present({ ...process.env, ...options.env }),
    FAP_DRIVERS_STATE: join(dir, "state"),
    FAP_DRIVERS_PATH: drivers,
    [KIT_ENV.record]: record,
    [KIT_ENV.mode]: "hold",
    [KIT_ENV.hold]: holdFile,
    FAKE_ACP_SENT: sentFile,
    FAKE_ACP: JSON.stringify({
      caps: transcript.agent_capabilities,
      updates: transcript.updates,
      ...options.fake,
    }),
  };
  const faces: Bun.Subprocess<"pipe", "pipe", "pipe">[] = [];

  const spawn = () => {
    const surface = options.surface === undefined ? [] : ["--surface", options.surface];
    const child = Bun.spawn([...options.face, "acp", "--harness", spec.id, ...surface], {
      cwd: dir,
      env,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    faces.push(child);
    return child;
  };

  const start = (): FaceChild => {
    const child = spawn();
    const stdin = new WritableStream<Uint8Array>({
      write: async (chunk) => {
        void child.stdin.write(chunk);
        await child.stdin.flush();
      },
      close: async () => {
        await child.stdin.end();
      },
    });
    return { stdin, stdout: child.stdout, exited: child.exited };
  };

  const client = (answer?: Served): Client => {
    const child = spawn();
    const received: Json[] = [];
    const waiting: { session: string; wanted: (u: Json) => boolean; found: (u: Json) => void }[] =
      [];
    const updateOf = (params: Json): Json => (isRecord(params["update"]) ? params["update"] : {});
    const connection = openConnection({
      frames: readFrames(child.stdout),
      write: (frame) => {
        void child.stdin.write(`${JSON.stringify(frame)}\n`);
        void child.stdin.flush();
      },
      serve:
        answer ??
        ((method) => Promise.reject(new Error(`the client stand-in serves no ${method}`))),
      notified: (method, params) => {
        if (method !== "session/update") return;
        received.push(params);
        for (const waiter of [...waiting])
          if (params["sessionId"] === waiter.session && waiter.wanted(updateOf(params))) {
            waiting.splice(waiting.indexOf(waiter), 1);
            waiter.found(updateOf(params));
          }
      },
    });
    return {
      connection,
      updates: (session) =>
        received.filter((params) => params["sessionId"] === session).map(updateOf),
      until: (session, wanted) => {
        const seen = received.find(
          (params) => params["sessionId"] === session && wanted(updateOf(params)),
        );
        if (seen !== undefined) return Promise.resolve(updateOf(seen));
        return new Promise((found) => waiting.push({ session, wanted, found }));
      },
    };
  };

  const close = async (): Promise<string | undefined> => {
    writeFileSync(holdFile, "");
    const problems: string[] = [];
    for (const child of faces) {
      await child.stdin.end();
      const ended = await Promise.race([child.exited, Bun.sleep(WAIT_MS).then(() => undefined)]);
      if (ended === undefined) {
        child.kill("SIGKILL");
        problems.push(`a face did not exit: ${await new Response(child.stderr).text()}`);
      }
    }
    const listed = await host().thread_list({
      all_scope: true,
      state: ["running", "idle", "archived"],
    });
    for (const { thread } of listed.kind === "ok" ? listed.threads : []) {
      for await (const event of host().events({ thread, until_idle: true }))
        if (event.kind === "idle") break;
    }
    for (const fact of parseFacts(textOf(record))) {
      if (fact.kind !== "launch" || (await gone(fact.pid))) continue;
      problems.push(`agent ${fact.pid} still runs`);
      if (await isSameProcess(fact.pid, fact.started_at)) await endGroup(fact.pid, "SIGKILL");
    }
    return problems.length === 0 ? undefined : problems.join("; ");
  };

  const host = () => kitClient(env, dir, {});
  const view = async (thread: string): Promise<Json> => {
    const read = await host().thread_read({ thread });
    return read.kind === "ok" ? Object.fromEntries(Object.entries(read.thread)) : {};
  };
  return {
    dir,
    start,
    client,
    hold: async () => {
      rmSync(heldFile(holdFile), { force: true });
      rmSync(holdFile, { force: true });
      return waitForFile(heldFile(holdFile), WAIT_MS);
    },
    release: () => writeFileSync(holdFile, ""),
    agentSession: async (thread) => {
      const id = (await view(thread))["session_id"];
      return typeof id === "string" ? id : undefined;
    },
    status: async (thread) => {
      const status = (await view(thread))["status"];
      return typeof status === "string" ? status : undefined;
    },
    sent: () => lines(sentFile),
    read: () =>
      parseFacts(textOf(record)).flatMap((fact) => {
        if (fact.kind !== "stdin") return [];
        const frame: unknown = JSON.parse(fact.text);
        return isRecord(frame) ? [frame] : [];
      }),
    close,
  };
};
