import { readFile } from "node:fs/promises";
import type { Env } from "../driver/contract.ts";
import { isRecord } from "./files.ts";
import type { RunnerOptions } from "./lifetime.ts";
import { guardRunnerLog } from "./runner-log.ts";

// The local launcher writes stdin; a terminal launcher writes a private FIFO. Neither
// connects raw stderr to runner.log, even while the handover is still unread.
const takeEnv = async (
  input: Promise<string>,
): Promise<{ env: Env; handed: Record<string, string> }> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), 30_000);
  });
  try {
    const text = await Promise.race([input, late]);
    const json: unknown = text === undefined ? undefined : JSON.parse(text);
    if (!isRecord(json)) process.exit(1);
    const entries = Object.entries(json);
    if (!entries.every((entry): entry is [string, string] => typeof entry[1] === "string"))
      process.exit(1);
    const handed = Object.fromEntries(entries);
    return { env: { ...process.env, ...handed }, handed };
  } finally {
    clearTimeout(timer);
  }
};

export const runnerInput = async (
  args: readonly string[],
): Promise<{ threadDir: string; options: RunnerOptions }> => {
  const [threadDir, generation, ...flags] = args;
  if (threadDir === undefined)
    throw new TypeError(
      "usage: runner.ts <thread dir> [generation [--await-spawn] [--env-stdin | --env-fifo <path>]]",
    );
  const index = flags.indexOf("--env-fifo");
  const fifo = index < 0 ? undefined : flags[index + 1];
  const input =
    fifo !== undefined
      ? readFile(fifo, "utf8")
      : flags.includes("--env-stdin")
        ? Bun.stdin.text()
        : undefined;
  const taken = input === undefined ? undefined : await takeEnv(input);
  if (taken !== undefined) guardRunnerLog(Object.values(taken.handed), threadDir);
  const killAfter = process.env["OMO_HARNESS_KILL_AFTER_MS"];
  return {
    threadDir,
    options: {
      ...taken,
      ...(generation === undefined ? {} : { generation: Number(generation) }),
      ...(killAfter === undefined ? {} : { kill_after_ms: Number(killAfter) }),
    },
  };
};
