import { providerArgs } from "./local.ts";
import { join } from "node:path";
import type { Env } from "../../driver-kit/contract.ts";
import { parseFrame } from "../../driver-kit/frames.ts";
import type { Clock } from "../../driver-kit/rpc-answers.ts";
import type { Ask, Frame } from "../../driver-kit/specs.ts";
import { isRecord } from "../../core/disk/files.ts";
import { initialize, INITIALIZED, isReplyTo, replyError } from "./wire.ts";

// One short conversation with an app server outside any turn: a sign-in check, the model list,
// a fork. It runs over the server's stdio when the runner owns it, or over the control socket's
// WebSocket when the server is already running.

export type Target =
  | {
      readonly kind: "stdio";
      readonly binary: string;
      readonly provider?: string;
      readonly env: Env;
      readonly cwd: string;
    }
  | { readonly kind: "socket"; readonly socket: string };

/** Where a running app server listens, as `codex app-server daemon` places it. */
export const controlSocket = (env: Env, home: string): string =>
  join(
    env["CODEX_HOME"] ?? join(env["HOME"] ?? home, ".codex"),
    "app-server-control",
    "app-server-control.sock",
  );

export const ownTarget = (binary: string, env: Env, cwd: string, provider?: string): Target => ({
  ...(provider === undefined ? {} : { provider }),
  kind: "stdio",
  binary,
  env,
  cwd,
});

export const HANDSHAKE_MS = 5_000;

export type Link = {
  readonly send: (frame: Frame) => void;
  /** Answers a function that stops this listener. */
  readonly listen: (listener: (frame: Frame) => void) => () => void;
  readonly closed: Promise<string>;
  readonly close: () => Promise<void>;
};

// How long a server whose input ended may take to exit before it is killed.
export const CLOSE_GRACE_MS = 2_000;

const present = (env: Env): Record<string, string> =>
  Object.fromEntries(
    Object.entries(env).flatMap(([key, value]) => (value === undefined ? [] : [[key, value]])),
  );

const listeners = () => {
  const all = new Set<(frame: Frame) => void>();
  return {
    tell: (frame: Frame) => {
      for (const listener of [...all]) listener(frame);
    },
    listen: (listener: (frame: Frame) => void) => {
      all.add(listener);
      return () => {
        all.delete(listener);
      };
    },
  };
};

const stdioLink = (target: Extract<Target, { kind: "stdio" }>, clock: Clock): Link => {
  const child = Bun.spawn([target.binary, "app-server", ...providerArgs(target.provider)], {
    cwd: target.cwd,
    env: present(target.env),
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  const heard = listeners();
  void (async () => {
    let rest = "";
    for await (const chunk of child.stdout.pipeThrough(new TextDecoderStream())) {
      const lines = (rest + chunk).split("\n");
      rest = lines.pop() ?? "";
      for (const line of lines) {
        const frame = parseFrame(line);
        if (frame !== undefined) heard.tell(frame);
      }
    }
  })();
  const closed = child.exited.then(async (code) => {
    const stderr = (await new Response(child.stderr).text()).trim().slice(-1_000);
    return `codex app-server exited with code ${code}${stderr === "" ? "" : `: ${stderr}`}`;
  });
  return {
    send: (frame) => {
      void child.stdin.write(`${JSON.stringify(frame)}\n`);
      void child.stdin.flush();
    },
    listen: heard.listen,
    closed,
    // The runner's own child: its input ends, and past the grace it is killed outright.
    close: async () => {
      void child.stdin.end();
      const exited = new AbortController();
      const grace = clock.sleep(CLOSE_GRACE_MS, exited.signal).then(() => {
        if (!exited.signal.aborted) child.kill("SIGKILL");
      });
      await child.exited;
      exited.abort();
      await grace;
    },
  };
};

type Opening = { readonly link: Promise<Link>; readonly cancel: () => void };

/** Nothing accepted a connection on the socket: the file is there, but no server listens. */
export class NoServer extends Error {
  constructor(socket: string) {
    super(`no codex app server accepts connections on ${socket}`);
    this.name = "NoServer";
  }
}

// Bun names how the WebSocket's own connection failed: "Failed to connect" when nothing accepted
// it (a socket file left behind), otherwise the upgrade's own failure ("Expected 101 status code:
// 403"). The diagnosis comes from that one connection; nothing else is opened to find out.
const NOT_CONNECTED = /Failed to connect/;

// The socket is closed by `cancel` whether or not its upgrade has finished.
const socketLink = (socket: string): Opening => {
  const ws = new WebSocket(`ws+unix://${socket}`);
  const heard = listeners();
  const ended = Promise.withResolvers<string>();
  const link = new Promise<Link>((resolve, reject) => {
    ws.onmessage = (event) => {
      const frame = typeof event.data === "string" ? parseFrame(event.data) : undefined;
      if (frame !== undefined) heard.tell(frame);
    };
    ws.onerror = (event) => {
      const said = "message" in event && typeof event.message === "string" ? event.message : "";
      reject(
        NOT_CONNECTED.test(said)
          ? new NoServer(socket)
          : new Error(`the WebSocket upgrade on ${socket} failed${said === "" ? "" : `: ${said}`}`),
      );
    };
    ws.onclose = (event) => {
      const reason = event.reason === "" ? "" : ` ${event.reason}`;
      ended.resolve(`the server closed the connection (${event.code}${reason})`);
      reject(new Error(`the connection on ${socket} closed before it opened`));
    };
    ws.onopen = () => {
      resolve({
        send: (frame) => {
          ws.send(JSON.stringify(frame));
        },
        listen: heard.listen,
        closed: ended.promise,
        close: () => {
          ws.close();
          return Promise.resolve();
        },
      });
    };
  });
  return { link, cancel: () => ws.close() };
};

// Queries waiting for a reply are failed together when the link ends; a settled one is no longer
// among them, so a long conversation leaves nothing behind on the link.
export const askOver = (link: Link): Ask => {
  const pending = new Set<(error: Error) => void>();
  let closed: string | undefined;
  void link.closed.then((why) => {
    closed = why;
    for (const fail of pending) fail(new Error(why));
    pending.clear();
  });
  return async (make) => {
    if (closed !== undefined) throw new Error(closed);
    const query = make(crypto.randomUUID());
    const reply = Promise.withResolvers<Frame>();
    pending.add(reply.reject);
    const stop = link.listen((frame) => {
      if (query.match(frame)) reply.resolve(frame);
    });
    try {
      link.send(query.send);
      return await reply.promise;
    } finally {
      stop();
      pending.delete(reply.reject);
    }
  };
};

// A target that cannot even be opened (a spawn refused, a socket path the WebSocket rejects) is a
// failed opening, never a throw that would leave the handshake deadline armed.
const openTarget = (target: Target, clock: Clock): Opening => {
  try {
    if (target.kind === "socket") return socketLink(target.socket);
    const link = stdioLink(target, clock);
    return { link: Promise.resolve(link), cancel: () => void link.close() };
  } catch (error) {
    return {
      link: Promise.reject(error instanceof Error ? error : new Error(String(error))),
      cancel: () => undefined,
    };
  }
};

/**
 * Opens the target, completes `initialize`, runs `work`, and closes. One deadline covers the
 * connection and `initialize`, so a peer that never upgrades or never answers is given up on and
 * its connection closed. Throws the server's own text when it refuses.
 */
export const withServer = async <T>(
  target: Target,
  clock: Clock,
  work: (ask: Ask) => Promise<T>,
): Promise<T> => {
  const deadline = new AbortController();
  const late = clock.sleep(HANDSHAKE_MS, deadline.signal).then((): undefined => {
    if (!deadline.signal.aborted)
      throw new Error("the server did not complete the handshake in time");
    return undefined;
  });
  // Settled either way, so an early failure leaves no unhandled deadline behind.
  late.catch(() => undefined);
  const opening = openTarget(target, clock);
  let link: Link | undefined;
  try {
    link = await Promise.race([opening.link, late]);
    if (link === undefined) throw new Error("the handshake was abandoned");
    const ask = askOver(link);
    const id = crypto.randomUUID();
    const reply = await Promise.race([
      ask(() => ({ send: initialize(id), match: (frame) => isReplyTo(frame, id) })),
      late,
    ]);
    deadline.abort();
    if (reply === undefined) throw new Error("the handshake was abandoned");
    const refused = replyError(reply);
    if (refused !== undefined) throw new Error(`codex refused initialize: ${refused}`);
    if (!isRecord(reply["result"])) throw new Error("codex answered initialize without a result");
    link.send(INITIALIZED);
    return await work(ask);
  } finally {
    deadline.abort();
    if (link === undefined) opening.cancel();
    else await link.close();
  }
};
