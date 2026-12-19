import { expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendEvent } from "../src/core/events/event-append.ts";

const MODULE = join(import.meta.dir, "..", "src", "core", "events", "event-append.ts");
const EACH = 200;

// Each writer appends EACH lines naming itself, the way a runner and a retract share one log.
const writer = (path: string, name: string) =>
  Bun.spawn(
    [
      process.execPath,
      "-e",
      `const { appendEvent } = await import(${JSON.stringify(MODULE)});
       for (let i = 0; i < ${EACH}; i += 1)
         appendEvent(${JSON.stringify(path)}, (seq) => JSON.stringify({ seq, by: "${name}" }) + "\\n");`,
    ],
    { stdout: "ignore", stderr: "inherit" },
  );

test("two processes appending to one log give out every seq once, in file order", async () => {
  const dir = mkdtempSync(join(tmpdir(), "omo-harness-events-"));
  const path = join(dir, "events.ndjson");
  try {
    const codes = await Promise.all([writer(path, "a"), writer(path, "b")].map((c) => c.exited));
    const lines = readFileSync(path, "utf8").trimEnd().split("\n");
    const parsed = lines.map((line): { seq: number; by: string } => JSON.parse(line));

    expect(codes).toEqual([0, 0]);
    expect(parsed.map((line) => line.seq)).toEqual(lines.map((_, at) => at + 1));
    expect(parsed.filter((line) => line.by === "a")).toHaveLength(EACH);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a line a dead writer left unfinished is cut off and its seq given out again", () => {
  const dir = mkdtempSync(join(tmpdir(), "omo-harness-events-"));
  const path = join(dir, "events.ndjson");
  try {
    appendFileSync(path, '{"seq":1}\n{"seq":2,"turn_');
    const once = appendEvent(
      path,
      (seq) => `${JSON.stringify({ seq, kind: "turn_ended", turn_id: "t0001" })}\n`,
      "t0001",
    );
    const twice = appendEvent(path, (seq) => `${JSON.stringify({ seq })}\n`, "t0001");

    expect([once, twice]).toEqual([true, false]);
    expect(readFileSync(path, "utf8")).toBe(
      '{"seq":1}\n{"seq":2,"kind":"turn_ended","turn_id":"t0001"}\n',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
