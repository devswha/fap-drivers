import { mock } from "bun:test";
import * as child from "node:child_process";
import type { Audit } from "./audit-fs.ts";

// A child's output descriptors are writes of the process that hands them over: a file opened
// here (an fd, or a stream with an fd) and passed as stdout, stderr or a further stdio slot is
// written by the child for as long as it runs. Those targets are audited at the hand-over, in
// the parent's scope. What the child writes by name (its cwd, a shell `>` redirection) is not
// visible from here; a Bun child is audited in its own process instead (audit-bun.ts).
const LAUNCHERS = [
  "spawn",
  "spawnSync",
  "exec",
  "execSync",
  "execFile",
  "execFileSync",
  "fork",
] as const;

const optionsOf = (args: readonly unknown[]): object | undefined =>
  args.findLast(
    (arg): arg is object => typeof arg === "object" && arg !== null && !Array.isArray(arg),
  );

const outputs = (stdio: unknown): unknown[] =>
  Array.isArray(stdio) ? stdio.slice(1) : stdio === undefined ? [] : [stdio, stdio];

export const wrapChildProcess = (audit: Audit, pathOf: (value: unknown) => unknown): void => {
  const wrapped: Record<string, unknown> = {};
  for (const name of LAUNCHERS) {
    const real: unknown = Reflect.get(child, name);
    if (typeof real !== "function") continue;
    wrapped[name] = (...args: unknown[]) => {
      const options = optionsOf(args.slice(1));
      const stdio: unknown = options === undefined ? undefined : Reflect.get(options, "stdio");
      outputs(stdio).forEach((target, index) => {
        if (typeof target !== "string" && target !== null && target !== undefined)
          audit(`child_process.${name}.stdio[${index + 1}]`, pathOf(target));
      });
      return Reflect.apply(real, child, args);
    };
  }
  const api = { ...child, ...wrapped };
  void mock.module("node:child_process", () => ({ ...api, default: api }));
};
