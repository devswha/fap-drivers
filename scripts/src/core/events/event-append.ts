import { Refusal } from "../primitives/result.ts";
import {
  appendFileSync,
  closeSync,
  fstatSync,
  ftruncateSync,
  linkSync,
  openSync,
  readFileSync,
  readSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { asNumber, hasCode } from "../disk/files.ts";

// A thread's event log has more than one writer: its runner, and a call that ends a turn no
// runner will run (a retract). Each event's `seq` is taken from the last complete line of the
// file, under the log's lock, so two writers never give out one `seq` and the file stays in `seq`
// order. The lock is a file made by a hard link of one that already holds its holder's pid, so it
// never exists without one; a lock whose holder died is taken over. Appends stay synchronous, so
// the events of one writer land in the order it made them.

const LOCK_WAIT_MS = 10_000;
const PAUSE_MS = 2;
const CHUNK = 65_536;
const nap = new Int32Array(new SharedArrayBuffer(4));

const holderGone = (lock: string): string | undefined => {
  let text: string;
  try {
    text = readFileSync(lock, "utf8");
  } catch (error) {
    if (hasCode(error, "ENOENT")) return undefined;
    throw error;
  }
  try {
    process.kill(Number(text), 0);
    return undefined;
  } catch (error) {
    return hasCode(error, "ESRCH") ? text : undefined;
  }
};

const takeLock = (lock: string): void => {
  const mine = `${lock}.${process.pid}`;
  writeFileSync(mine, String(process.pid));
  try {
    const deadline = Date.now() + LOCK_WAIT_MS;
    for (;;) {
      try {
        linkSync(mine, lock);
        return;
      } catch (error) {
        if (!hasCode(error, "EEXIST")) throw error;
      }
      const dead = holderGone(lock);
      if (dead !== undefined) {
        // Removed only while it still names the dead holder, never a live taker's fresh lock.
        if (holderGone(lock) === dead) rmSync(lock, { force: true });
        continue;
      }
      if (Date.now() >= deadline)
        throw new Refusal("writes_held", `the event log lock ${lock} stayed held`);
      Atomics.wait(nap, 0, 0, PAUSE_MS);
    }
  } finally {
    rmSync(mine, { force: true });
  }
};

const fieldsOf = (line: string): Readonly<Record<string, unknown>> | undefined => {
  try {
    const parsed: unknown = JSON.parse(line);
    return typeof parsed === "object" && parsed !== null
      ? Object.fromEntries(Object.entries(parsed))
      : undefined;
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
};

// Where the last newline before `end` is, read backwards a chunk at a time; -1 when none is.
const newlineBefore = (fd: number, end: number): number => {
  const buffer = Buffer.alloc(CHUNK);
  for (let stop = end; stop > 0;) {
    const start = Math.max(0, stop - CHUNK);
    const read = readSync(fd, buffer, 0, stop - start, start);
    const at = buffer.subarray(0, read).lastIndexOf(10);
    if (at !== -1) return start + at;
    stop = start;
  }
  return -1;
};

// A writer that died mid-line left it unterminated: it is cut off, so the next line starts
// clean, and the `seq` of the last complete line is answered.
const lastSeq = (fd: number): number => {
  const size = fstatSync(fd).size;
  const lastNewline = newlineBefore(fd, size);
  if (lastNewline + 1 !== size) ftruncateSync(fd, lastNewline + 1);
  if (lastNewline === -1) return 0;
  const start = newlineBefore(fd, lastNewline) + 1;
  const line = Buffer.alloc(lastNewline - start);
  readSync(fd, line, 0, line.length, start);
  return asNumber(fieldsOf(line.toString("utf8"))?.["seq"]) ?? 0;
};

const endedIn = (path: string, turn: string): boolean =>
  readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line.includes("turn_ended"))
    .map(fieldsOf)
    .some((event) => event?.["kind"] === "turn_ended" && event["turn_id"] === turn);

/**
 * Appends the line `render(seq)` makes, with the next `seq`. With `onceFor`, nothing is appended
 * when that turn's `turn_ended` is already in the log; answers whether a line was appended.
 */
export const appendEvent = (
  path: string,
  render: (seq: number) => string,
  onceFor?: string,
): boolean => {
  const lock = `${path}.lock`;
  takeLock(lock);
  try {
    const fd = openSync(path, "a+");
    try {
      const seq = lastSeq(fd) + 1;
      if (onceFor !== undefined && endedIn(path, onceFor)) return false;
      appendFileSync(fd, render(seq));
      return true;
    } finally {
      closeSync(fd);
    }
  } finally {
    rmSync(lock, { force: true });
  }
};
