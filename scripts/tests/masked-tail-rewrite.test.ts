import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { maskedTail } from "../src/core/masked-tail.ts";
import { HIDDEN } from "../src/core/redact.ts";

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
    (line) => `[${line}]`,
  );
  await tail.drained;
  expect({ file: readFileSync(path, "utf8"), seen }).toEqual({
    file: `[one ${HIDDEN}]\n[two]\n[last]`,
    seen: [`[one ${HIDDEN}]`, "[two]", "[last]"],
  });
});
