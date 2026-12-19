import { renameSync, writeFileSync } from "node:fs";

// Preloaded into a bell holder: once the bell's socket is bound, its path is written to
// HOLD_MARK and the process stops there, so a test can kill it at that very point.
const listen = Bun.listen;
Reflect.set(Bun, "listen", (...args: Parameters<typeof Bun.listen>) => {
  const listener = listen.apply(Bun, args);
  const mark = process.env["HOLD_MARK"];
  if (mark !== undefined) {
    const [options] = args;
    // Published by rename, so a reader never sees the mark before the path is in it.
    writeFileSync(`${mark}.tmp`, "unix" in options ? options.unix : "");
    renameSync(`${mark}.tmp`, mark);
    Bun.sleepSync(600_000);
  }
  return listener;
});
