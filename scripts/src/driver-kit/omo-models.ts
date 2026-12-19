import { join } from "node:path";
import type { Host, Model } from "./contract.ts";
import { childEnv } from "../core/env-secrets/env.ts";
import { asText, isRecord } from "../core/disk/files.ts";
import { Refusal } from "../core/primitives/result.ts";

// What an omo-compatible binary says about models without starting a session: the list it
// prints with `--list-models`, and the default its settings name. Both run with the child's
// scrubbed environment, so they read the agent dir the child itself will load.

const TIMEOUT_MS = 60_000;

const run = async (binary: string, args: readonly string[], env: Record<string, string>) => {
  const child = Bun.spawn([binary, ...args], {
    env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: TIMEOUT_MS,
  });
  const [stdout, stderr, exit_code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { stdout, stderr, exit_code };
};

// `--list-models` prints a `provider  model  context ...` table under one header row.
const parseTable = (stdout: string): Model[] =>
  stdout.split("\n").flatMap((line) => {
    const [provider, id] = line.trim().split(/\s+/);
    if (provider === undefined || id === undefined || provider === "provider") return [];
    return [{ id: `${provider}/${id}` }];
  });

export const listOmoModels = async (
  host: Host,
  binary: string,
  scrub: readonly string[],
): Promise<readonly Model[]> => {
  const listed = await run(binary, ["--list-models"], childEnv(host.env, { scrub }));
  const models = parseTable(listed.stdout);
  if (listed.exit_code === 0 && models.length > 0) return models;
  throw new Refusal("harness_unavailable", "`--list-models` did not return a model list.", {
    next_action: `Run \`${binary} --list-models\` in a terminal.`,
    details: {
      exit_code: listed.exit_code,
      output: `${listed.stdout}${listed.stderr}`.trim().slice(-600),
    },
  });
};

const readJson = async (path: string): Promise<unknown> => {
  try {
    return await Bun.file(path).json();
  } catch {
    // A missing or unreadable settings file names no default, as for omo itself.
    return undefined;
  }
};

const agentDir = async (binary: string, env: Record<string, string>) => {
  const answered = await run(binary, ["config", "agent-dir", "--json"], env);
  if (answered.exit_code !== 0) return undefined;
  try {
    const record: unknown = JSON.parse(answered.stdout);
    return isRecord(record) && record["ok"] === true ? asText(record["dir"]) : undefined;
  } catch {
    // A binary without the subcommand prints help text, which names no agent dir.
    return undefined;
  }
};

/**
 * The provider-qualified model omo runs when it is given none: `defaultProvider/defaultModel`
 * from settings.json in the agent dir the binary resolves. Refuses when either is unset, so a
 * provider is never guessed.
 */
export const omoDefaultModel = async (
  host: Host,
  binary: string,
  scrub: readonly string[],
): Promise<string> => {
  const dir = await agentDir(binary, childEnv(host.env, { scrub }));
  const settings = dir === undefined ? undefined : await readJson(join(dir, "settings.json"));
  const provider = isRecord(settings) ? asText(settings["defaultProvider"]) : undefined;
  const model = isRecord(settings) ? asText(settings["defaultModel"]) : undefined;
  if (provider && model) return `${provider}/${model}`;
  throw new Refusal("invalid_arguments", "omo's settings name no default provider and model.", {
    next_action: "Pass model as provider/id, or set defaultProvider and defaultModel in omo.",
    details: { reason: "model_required", ...(dir === undefined ? {} : { agent_dir: dir }) },
  });
};
