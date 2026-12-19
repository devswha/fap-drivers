import { basename } from "node:path";
import type { HarnessEvent } from "../../driver-kit/contract.ts";
import { asNumber, isRecord } from "../disk/files.ts";

/**
 * A turn's failed tool calls: how many, and how many since its last successful file edit (all of
 * them when nothing was edited). A parent reads an unresolved failure here instead of the transcript.
 */
export type Failures = { readonly count: number; readonly since_last_edit: number };

type ToolStart = Extract<HarnessEvent, { readonly type: "tool_start" }>;
type ToolEnd = Extract<HarnessEvent, { readonly type: "tool_end" }>;

// The names the drivers give a file edit: Claude Code's Edit, MultiEdit, Write and NotebookEdit,
// the codex app server's file change (apply_patch), pi's, omp's and omo's edit and write, and
// Antigravity's file tools. Compared without case, so `Write` and `write` are one tool.
const EDITS = new Set([
  "edit",
  "multiedit",
  "write",
  "notebookedit",
  "apply_patch",
  "write_to_file",
  "replace_file_content",
  "multi_replace_file_content",
]);

// A search or compare program answers "no match" or "differs" with exit 1: an answer, not a failure.
const PROBES = new Set(["rg", "grep", "egrep", "fgrep", "test", "[", "diff"]);
const SHELLS = new Set(["sh", "bash", "zsh", "dash"]);
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

// The words of one simple command, or undefined when the text chains several (a pipe, a list, a
// background job, a second line) or leaves a quote open: its exit code is then not one program's.
const wordsOf = (command: string): string[] | undefined => {
  const words: string[] = [];
  let word: string | undefined;
  let quote: string | undefined;
  for (let at = 0; at < command.length; at += 1) {
    const char = command.charAt(at);
    if (quote !== undefined) {
      if (char === quote) quote = undefined;
      else if (char === "\\" && quote === '"') word = `${word ?? ""}${command.charAt((at += 1))}`;
      else word = `${word ?? ""}${char}`;
    } else if (char === "'" || char === '"') {
      quote = char;
      word ??= "";
    } else if (char === "\\") word = `${word ?? ""}${command.charAt((at += 1))}`;
    else if ("|;&\n".includes(char)) return undefined;
    else if (char === " " || char === "\t") {
      if (word !== undefined) words.push(word);
      word = undefined;
    } else word = `${word ?? ""}${char}`;
  }
  if (quote !== undefined) return undefined;
  if (word !== undefined) words.push(word);
  return words;
};

// The program a command runs, past leading variable assignments and through a `sh -c` style
// wrapper (codex hands its commands over as `bash -lc '<command>'`).
const programOf = (command: string): string | undefined => {
  const words = wordsOf(command);
  if (words === undefined) return undefined;
  const at = words.findIndex((word) => !ASSIGNMENT.test(word));
  const [first, flag, script, ...rest] = at < 0 ? [] : words.slice(at);
  if (first === undefined) return undefined;
  const name = basename(first);
  const wrapped = SHELLS.has(name) && flag !== undefined && /^-[a-z]*c$/.test(flag);
  if (wrapped && script !== undefined && rest.length === 0) return programOf(script);
  return name;
};

const commandOf = (input: unknown): string | undefined =>
  isRecord(input) && typeof input["command"] === "string" ? input["command"] : undefined;

// Only a call that tells both its command and its exit code can be told apart; any other failed
// call counts.
const isProbeAnswer = (command: string | undefined, exit_code: number | undefined): boolean => {
  if (command === undefined || exit_code !== 1) return false;
  const program = programOf(command);
  return program !== undefined && PROBES.has(program);
};

export type FailureTally = {
  readonly started: (event: ToolStart) => void;
  readonly ended: (event: ToolEnd) => void;
  readonly failures: () => Failures;
};

/** Folds one turn's tool calls as they stream, so the turn's failures are computed once. */
export const tallyFailures = (): FailureTally => {
  const open = new Map<string, { readonly name: string; readonly command?: string }>();
  let count = 0;
  let since_last_edit = 0;
  return {
    started: (event) => {
      const command = commandOf(event.input);
      open.set(event.id, { name: event.name, ...(command === undefined ? {} : { command }) });
    },
    ended: (event) => {
      const call = open.get(event.id);
      open.delete(event.id);
      if (event.failed !== true) {
        if (call !== undefined && EDITS.has(call.name.toLowerCase())) since_last_edit = 0;
        return;
      }
      if (isProbeAnswer(call?.command, event.exit_code)) return;
      count += 1;
      since_last_edit += 1;
    },
    failures: () => ({ count, since_last_edit }),
  };
};

/** A stored result's failures, or undefined when it has none in that shape. */
export const storedFailures = (value: unknown): Failures | undefined => {
  if (!isRecord(value)) return undefined;
  const count = asNumber(value["count"]);
  const since_last_edit = asNumber(value["since_last_edit"]);
  return count === undefined || since_last_edit === undefined
    ? undefined
    : { count, since_last_edit };
};
