import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

export const PROBE_ENV = "FAKE_CLAUDE_SDK_PROBE";

// The fake keeps each session's prompts in a file under the thread's folder, so a fork copies it
// and a resumed or forked session can say what it holds.
export const sessionFile = (dir: string, id: string): string =>
  join(dir, ".fake-claude-sessions", `${id}.ndjson`);

export const remember = (dir: string, id: string, text: string): void => {
  mkdirSync(join(dir, ".fake-claude-sessions"), { recursive: true });
  appendFileSync(sessionFile(dir, id), `${JSON.stringify(text)}\n`);
};

export const recall = (dir: string, id: string): string[] =>
  existsSync(sessionFile(dir, id))
    ? readFileSync(sessionFile(dir, id), "utf8")
        .split("\n")
        .filter((line) => line !== "")
        .map((line) => String(JSON.parse(line)))
    : [];

// A fork writes which session it copied next to the copy; the fake Claude Code that resumes the
// copy reports it, because it is the process that runs with the kit's environment.
const forkMark = (dir: string, id: string): string =>
  join(dir, ".fake-claude-sessions", `${id}.forked-from`);

export const markFork = (dir: string, source: string, copy: string): void => {
  writeFileSync(forkMark(dir, copy), source);
};

/** The session a copy came from, read once: the copy is made once, however often it is resumed. */
export const forkedFrom = (dir: string, id: string): string | undefined => {
  const mark = forkMark(dir, id);
  if (!existsSync(mark)) return undefined;
  const source = readFileSync(mark, "utf8");
  rmSync(mark);
  return source;
};
