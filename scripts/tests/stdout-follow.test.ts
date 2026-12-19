import { expect, spyOn, test } from "bun:test";
import { closeSync, mkdtempSync, openSync, rmSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { tailFile } from "../src/core/disk/tail.ts";

test("a writer kept open streams complete lines without a helper process and drains the final fragment", async () => {
  const dir = mkdtempSync(join(tmpdir(), "stdout-follow-"));
  const path = join(dir, "stdout.ndjson");
  const fd = openSync(path, "w");
  const done = Promise.withResolvers<void>();
  const first = Promise.withResolvers<string>();
  const second = Promise.withResolvers<string>();
  const seen: string[] = [];
  const spawn = spyOn(Bun, "spawn");
  try {
    const tail = tailFile(path, done.promise, (line) => {
      seen.push(line);
      if (seen.length === 1) first.resolve(line);
      else second.resolve(line);
    });
    try {
      writeSync(fd, "one\ntw");
      tail.poke();
      expect(await first.promise).toBe("one");
      expect(seen).toEqual(["one"]);
      writeSync(fd, "o\nlast");
      tail.poke();
      expect(await second.promise).toBe("two");
    } finally {
      done.resolve();
      await tail.drained;
    }
    expect(seen).toEqual(["one", "two", "last"]);
    expect(spawn).not.toHaveBeenCalled();
  } finally {
    spawn.mockRestore();
    closeSync(fd);
    rmSync(dir, { recursive: true, force: true });
  }
}, 3000);
