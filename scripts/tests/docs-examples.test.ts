import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect } from "../sdk.ts";
import { COMMANDS } from "../src/faces/cli/commands.ts";

// Every command line and SDK call the README, SKILL.md and references/ show is one the code has:
// each `cli.ts <verb>` a command, each flag one its command lists (a `thread` verb's from its own
// --help), each `harness.<call>(` a call of the client or of device(name) (code-yeongyu/fap-drivers#19). Prose is not
// pinned; only what a reader would type is.

const ROOT = join(import.meta.dir, "..", "..");
const DOCS = [
  "README.md",
  "SKILL.md",
  ...readdirSync(join(ROOT, "references"))
    .filter((name) => name.endsWith(".md"))
    .map((name) => join("references", name)),
];

type Mention = { readonly where: string; readonly text: string };
const mentions = (pattern: RegExp, inCodeOnly: boolean): Mention[] =>
  DOCS.flatMap((doc) => {
    let code = false;
    return readFileSync(join(ROOT, doc), "utf8")
      .split("\n")
      .flatMap((line, index) => {
        if (line.startsWith("```")) {
          code = !code;
          return [];
        }
        if (inCodeOnly && !code) return [];
        return [...line.matchAll(pattern)].map((match) => ({
          where: `${doc}:${index + 1}`,
          text: match[0],
        }));
      });
  });

const isCommand = (verb: string): verb is keyof typeof COMMANDS => Object.hasOwn(COMMANDS, verb);

const usageOf = async (verb: string): Promise<string> => {
  if (!isCommand(verb)) return "";
  const module: { readonly usage?: string } = await COMMANDS[verb]();
  return module.usage ?? "";
};

const state = mkdtempSync(join(tmpdir(), "docs-examples-"));
afterAll(() => rmSync(state, { recursive: true, force: true }));

const threadHelp = new Map<string, string>();
const helpOf = async (verb: string): Promise<string> => {
  const known = threadHelp.get(verb);
  if (known !== undefined) return known;
  const child = Bun.spawn(
    [process.execPath, join(ROOT, "scripts", "cli.ts"), "thread", verb, "--help"],
    {
      env: { ...process.env, FAP_DRIVERS_STATE: state },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [out, err] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  threadHelp.set(verb, out + err);
  return out + err;
};

const CLI = /cli\.ts ([a-z][a-z-]*)(?: ([a-z][a-z-]*))?((?: [^`\n|]*?)?)(?=`|$|\n|\|)/g;

test("every cli.ts verb the docs show is a command", () => {
  const unknown = mentions(CLI, false)
    .map((mention) => ({
      ...mention,
      verb: /cli\.ts ([a-z][a-z-]*)/.exec(mention.text)?.[1] ?? "",
    }))
    .filter((mention) => !isCommand(mention.verb))
    .map((mention) => `${mention.where} ${mention.verb}`);

  expect(unknown).toEqual([]);
});

test("every flag the docs give a cli.ts command is one that command lists", async () => {
  const wrong: string[] = [];
  for (const mention of mentions(CLI, false)) {
    const [, verb = "", sub = ""] =
      /cli\.ts ([a-z][a-z-]*)(?: ([a-z][a-z-]*))?/.exec(mention.text) ?? [];
    const flags = mention.text.match(/(?<=\s)--[a-z][a-z-]*/g) ?? [];
    if (flags.length === 0 || !isCommand(verb)) continue;
    const listed = verb === "thread" && sub !== "" ? await helpOf(sub) : await usageOf(verb);
    for (const flag of flags)
      if (!listed.includes(flag)) wrong.push(`${mention.where} ${verb} ${sub} ${flag}`);
  }

  expect(wrong).toEqual([]);
});

test("every SDK call the docs' code shows is a call of the client or of device(name)", () => {
  const client = connect({ state_dir: state, home: state });
  const calls = new Set([...Object.keys(client), ...Object.keys(client.device("box"))]);
  const unknown = mentions(/\b(?:harness|far|client|fap)\.([a-z][a-z_]*)\(/g, true)
    .map((mention) => ({ ...mention, call: /\.([a-z][a-z_]*)\(/.exec(mention.text)?.[1] ?? "" }))
    .filter((mention) => !calls.has(mention.call))
    .map((mention) => `${mention.where} ${mention.call}`);

  expect(unknown).toEqual([]);
});
