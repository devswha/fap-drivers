import {
  closeSync,
  constants,
  createReadStream,
  openSync,
  unlinkSync,
  type ReadStream,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// A pipe a child writes into through a plain file descriptor. Bun ties a child's exit to the
// pipes it made for it, so a harness that exits while something still holds its output open
// would never be seen to exit; a descriptor handed over as a number is not tracked, and the exit
// is seen at once. The pipe is a FIFO of mode 600 with an unguessable name, unlinked as soon as
// both ends are open: nothing of it is left on disk, and only this process and the child hold it.

export type PrivatePipe = {
  /** The end to hand the child (as a stdio number); closed here once the child holds it. */
  readonly writer: number;
  /** What the child writes, until every writer has closed. */
  readonly reader: ReadStream;
  readonly closeWriter: () => void;
};

export const privatePipe = (): PrivatePipe => {
  const path = join(tmpdir(), `omo-harness-out-${process.pid}-${Bun.randomUUIDv7()}`);
  const made = Bun.spawnSync(["mkfifo", "-m", "600", path], { stdout: "ignore", stderr: "pipe" });
  if (made.exitCode !== 0)
    throw new Error(`could not create the output pipe: ${made.stderr.toString()}`);
  // Opened read-write first, so the reading open that follows has a writer and returns at once.
  const writer = openSync(path, constants.O_RDWR);
  const readerFd = openSync(path, constants.O_RDONLY);
  unlinkSync(path);
  let open = true;
  return {
    writer,
    reader: createReadStream("", { fd: readerFd }),
    closeWriter: () => {
      if (!open) return;
      open = false;
      closeSync(writer);
    },
  };
};
