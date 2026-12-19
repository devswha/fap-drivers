import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { hasCode } from "./files.ts";

// A steer's publisher wakes the runner's inbox through the inbox's own bell as well as through the
// inbox's watch on turns/: a directory watch can leave a change unreported (macOS under load), a
// second watch included. The bell is a unix socket the inbox listens on; a publisher connects and
// writes a byte, which is never dropped. The runtime serves sockets from its event loop, so no
// worker thread waits on a bell. Its address is kept in turns/.inbox, the socket itself in /tmp:
// a socket path is limited to about 100 bytes and a thread folder may be deeper. A bell nobody
// hung (no inbox, or its runner died) is absent or refuses, and the next inbox's first scan finds
// what was published.

const bellFile = (threadDir: string): string => join(threadDir, "turns", ".inbox");
const SOCKETS = "/tmp/omo-harness-bell-";

/** The socket a thread's bell file names, when it names one of the bells' own. */
export const bellSocket = (threadDir: string): string | undefined => {
  try {
    const socket = readFileSync(bellFile(threadDir), "utf8");
    return socket.startsWith(SOCKETS) ? socket : undefined;
  } catch (error) {
    if (hasCode(error, "ENOENT")) return undefined;
    throw error;
  }
};

/** Hangs the inbox's bell before its first scan; `onRing` runs on each ring. Answers its removal. */
export const hangBell = (threadDir: string, onRing: () => void): (() => Promise<void>) => {
  // A runner that died without closing its inbox left its socket: the next inbox takes it away.
  const left = bellSocket(threadDir);
  if (left !== undefined) rmSync(left, { force: true });
  const socket = `${SOCKETS}${Bun.randomUUIDv7().slice(-12)}.sock`;
  let hung = true;
  const ring = (): void => {
    if (hung) onRing();
  };
  // The address is recorded before the socket exists: a runner killed at any point after the bind
  // leaves a socket the next inbox and the rig can find through it.
  writeFileSync(bellFile(threadDir), socket, { mode: 0o600 });
  let listener: ReturnType<typeof Bun.listen>;
  try {
    listener = Bun.listen({
      unix: socket,
      socket: {
        open: ring,
        data: (connection) => {
          ring();
          connection.end();
        },
      },
    });
  } catch (error) {
    rmSync(socket, { force: true });
    rmSync(bellFile(threadDir), { force: true });
    throw error;
  }
  return () => {
    hung = false;
    listener.stop(true);
    rmSync(socket, { force: true });
    rmSync(bellFile(threadDir), { force: true });
    return Promise.resolve();
  };
};

const NO_BELL = ["ENOENT", "ECONNREFUSED", "ENOTSOCK", "ECONNRESET"];

/** Rings the bell of the inbox working the thread, when one is hung and listening. */
export const ringBell = async (threadDir: string): Promise<void> => {
  const socket = bellSocket(threadDir);
  if (socket === undefined) return;
  const rung = Promise.withResolvers<void>();
  try {
    await Bun.connect({
      unix: socket,
      socket: {
        // The ring is the connection and its byte; the publisher never waits for the inbox's end.
        open: (connection) => {
          connection.write("\n");
          connection.end();
          rung.resolve();
        },
        data: () => undefined,
        error: () => rung.resolve(),
        connectError: () => rung.resolve(),
      },
    });
  } catch (error) {
    if (NO_BELL.some((code) => hasCode(error, code))) return;
    throw error;
  }
  await rung.promise;
};
