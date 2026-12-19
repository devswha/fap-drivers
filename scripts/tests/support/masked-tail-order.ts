import { mock } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import type { appendText } from "../../src/core/redaction/publication.ts";

// One masked tail in a process of its own, whose file appends are held while a flush is asked:
// the child's line is being kept when the driver flushes. The held appends are then let go
// newest first, each to its end. Prints the file and the line count the flush returned.

const PUBLICATION = join(import.meta.dir, "..", "..", "src", "core", "redaction", "publication.ts");
const real: Record<string, unknown> = { ...(await import(PUBLICATION)) };
const found = real["appendText"];
if (typeof found !== "function") throw new TypeError("publication.ts exports no appendText");
const append: typeof appendText = (path, text) => Reflect.apply(found, undefined, [path, text]);
type Held = { readonly release: () => void; readonly done: Promise<void> };
const held: Held[] = [];
let holding = true;
let arrived = Promise.withResolvers<void>();
void mock.module(PUBLICATION, () => ({
  ...real,
  appendText: async (path: string, text: string): Promise<void> => {
    if (!holding || text === "") return append(path, text);
    const gate = Promise.withResolvers<void>();
    const done = gate.promise.then(() => append(path, text));
    held.push({ release: gate.resolve, done });
    arrived.resolve();
    return done;
  },
}));
const { maskedTail } = await import("../../src/core/process/masked-tail.ts");

const dir = process.argv[2] ?? "";
const path = join(dir, "out");
const reader = new PassThrough();
let owed = "MARK";
const tail = maskedTail(reader, path, () => undefined, ["handed-value-0001"], {
  line: (line) => line,
  turn: () => undefined,
  flush: () => {
    const out = owed;
    owed = "";
    return out;
  },
  end: () => "",
});
reader.write("one\n");
await arrived.promise;
arrived = Promise.withResolvers<void>();
const flushed = tail.flush();
holding = false;
for (let next = held.pop(); next !== undefined; next = held.pop()) {
  next.release();
  await next.done;
}
reader.end();
await tail.drained;
console.log(JSON.stringify({ file: readFileSync(path, "utf8"), count: await flushed }));
