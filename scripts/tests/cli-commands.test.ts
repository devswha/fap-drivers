import { expect, test } from "bun:test";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { COMMANDS } from "../src/faces/cli/commands.ts";

const DIR = join(import.meta.dir, "..", "src", "faces", "cli", "commands");
const CLI = join(import.meta.dir, "..", "cli.ts");

test("the command index lists exactly the files of the commands folder", async () => {
  const files = (await readdir(DIR)).filter((file) => file.endsWith(".ts"));
  expect(Object.keys(COMMANDS).sort()).toEqual(files.map((file) => file.slice(0, -3)).sort());
});

test("every listed command loads with its usage and its run", async () => {
  for (const load of Object.values(COMMANDS)) {
    const loaded: unknown = await load();
    expect(loaded).toMatchObject({ usage: expect.any(String), run: expect.any(Function) });
  }
});

test("a word that is no command prints the usage and exits 2", async () => {
  const proc = Bun.spawn(["bun", CLI, "no-such-command"], { stdout: "pipe", stderr: "pipe" });
  const [code, err] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
  expect(code).toBe(2);
  expect(err.startsWith("usage:")).toBe(true);
});
