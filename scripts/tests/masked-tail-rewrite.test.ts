import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { maskedTail } from "../src/core/process/masked-tail.ts";
import { HIDDEN } from "../src/core/redaction/redact.ts";

// A child's stdout is rewritten line by line before the text pass, the last line too when the
// child ends without a newline.

const SECRET = "ghp_7Qk2Vb9XrT4mLw8sZp3nYc6dHf1jEa5uGi0o";
let dir: string | undefined;
afterEach(() => {
  if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

test("every line is rewritten, the last one without a newline included, then masked", async () => {
  dir = mkdtempSync(join(tmpdir(), "masked-tail-"));
  const path = join(dir, "out");
  const seen: string[] = [];
  const tail = maskedTail(
    Readable.from([`one ${SECRET}\ntw`, "o\nlast"]),
    path,
    (line) => seen.push(line),
    [SECRET],
    { line: (line) => `[${line}]`, turn: () => undefined, flush: () => "", end: () => "" },
  );
  await tail.drained;
  expect({ file: readFileSync(path, "utf8"), seen }).toEqual({
    file: `[one ${HIDDEN}]\n[two]\n[last]`,
    seen: [`[one ${HIDDEN}]`, "[two]", "[last]"],
  });
});

test("a flush asked while a child's line is being kept is kept after it and counts it", async () => {
  dir = mkdtempSync(join(tmpdir(), "masked-tail-"));
  const child = Bun.spawn(
    [process.execPath, join(import.meta.dir, "support", "masked-tail-order.ts"), dir],
    { stdout: "pipe", stderr: "inherit" },
  );
  const out = await new Response(child.stdout).text();
  expect({ code: await child.exited, seen: JSON.parse(out) }).toEqual({
    code: 0,
    seen: { file: "one\nMARK\n", count: 2 },
  });
});

test("what the encoder still holds at the end goes out as lines of their own, after a last line with or without a newline", async () => {
  dir = mkdtempSync(join(tmpdir(), "masked-tail-"));
  const files = ["a\nlast", "a\nlast\n"].map((text, at) => {
    const path = join(dir ?? "", `out-${at}`);
    const tail = maskedTail(Readable.from([text]), path, () => undefined, [SECRET], {
      line: (line) => line,
      turn: () => undefined,
      flush: () => "",
      end: () => "held",
    });
    return tail.drained.then(() => readFileSync(path, "utf8"));
  });
  expect(await Promise.all(files)).toEqual(["a\nlast\nheld\n", "a\nlast\nheld\n"]);
});
