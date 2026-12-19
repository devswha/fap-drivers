import { readFile } from "node:fs/promises";
import type { Env } from "../../driver-kit/contract.ts";
import { isRecord } from "../disk/files.ts";
import { hiddenValues } from "../env-secrets/mcp-servers.ts";
import type { RunnerOptions } from "./lifetime.ts";
import { guardRunnerLog } from "./runner-log.ts";
import { hostSetting, isMcpName } from "../primitives/host-names.ts";

// The local launcher writes stdin; a terminal launcher writes a private FIFO. Neither
// connects raw stderr to runner.log, even while the handover is still unread.
const takeEnv = async (
  input: Promise<string>,
): Promise<{ env: Env; handed: Record<string, string>; secret_names: readonly string[] }> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), 30_000);
  });
  try {
    const text = await Promise.race([input, late]);
    if (text === undefined) process.exit(1);
    const [rawHanded, rawSecrets, ...extra] = text.trimEnd().split("\n");
    if (rawHanded === undefined || extra.length > 0) process.exit(1);
    const json: unknown = JSON.parse(rawHanded);
    if (!isRecord(json)) process.exit(1);
    const entries = Object.entries(json);
    if (!entries.every((entry): entry is [string, string] => typeof entry[1] === "string"))
      process.exit(1);
    const handed = Object.fromEntries(entries);
    const parsedSecrets: unknown = rawSecrets === undefined ? [] : JSON.parse(rawSecrets);
    if (
      !Array.isArray(parsedSecrets) ||
      !parsedSecrets.every(
        (name): name is string => typeof name === "string" && Object.hasOwn(handed, name),
      )
    )
      process.exit(1);
    // An MCP server's secret is for the session open only (core/env-secrets/mcp-servers.ts): it stays out of
    // the runner's environment, so no child, terminal or helper the runner starts inherits it.
    const env = Object.fromEntries(entries.filter(([name]) => !isMcpName(name)));
    return { env: { ...process.env, ...env }, handed, secret_names: parsedSecrets };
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
  if (taken !== undefined)
    guardRunnerLog(hiddenValues(taken.handed, new Set(taken.secret_names)), threadDir);
  const killAfter = hostSetting(process.env, "FAP_DRIVERS_KILL_AFTER_MS");
  return {
    threadDir,
    options: {
      ...taken,
      ...(generation === undefined ? {} : { generation: Number(generation) }),
      ...(killAfter === undefined ? {} : { kill_after_ms: Number(killAfter) }),
    },
  };
};
