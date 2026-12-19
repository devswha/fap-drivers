import { machineEnv } from "../../core/env-secrets/machine-env.ts";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { LEVELS, type Capabilities } from "../../driver-kit/capabilities.ts";
import type {
  Account,
  Host,
  Model,
  Surface,
  ThreadContext,
  Usable,
} from "../../driver-kit/contract.ts";
import { bunBinary } from "../../core/env-secrets/env.ts";
import { Refusal } from "../../core/primitives/result.ts";
import {
  importSdk,
  isFolder,
  SDK_INSTALL,
  versionProblem,
  sdkFolder,
  sdkFolderOf,
  type SdkAccount,
  type SdkLoader,
  type SdkQuery,
  type SdkUserMessage,
} from "./load.ts";
import { openSdkConversation } from "./turn.ts";

// Claude Code through the Claude Agent SDK: one live conversation per runner, so a steer joins
// the running turn and a model or effort change reaches the live session.

const capabilities: Capabilities = {
  steer: true,
  resume: true,
  fork: true,
  structured_output: "native",
  usage: "tokens+cost",
  presets: ["full-access", "auto", "accept-edits", "read-only"],
  reasoning: ["low", "medium", "high", "xhigh", "max"],
  handover: "index",
  // Names are not checked at create: the list lives in a started Claude Code, and create must
  // not start one. `models()` still answers it.
  models: "free",
  placement: "local",
  account: true,
  live_reconfigure: true,
};

// The thread's binary is the package folder `locate` found, or the claude executable the caller
// named in `bins`, which the SDK then runs instead of its own.
const executableOf = (binary: string): string | undefined =>
  isFolder(binary) ? undefined : binary;

const folderOfThread = (thread: ThreadContext): string =>
  isFolder(thread.binary) ? thread.binary : sdkFolder(thread.env, thread.env["HOME"] ?? homedir());

async function* nothing(): AsyncGenerator<SdkUserMessage> {}

// Sign-in and the model list come from Claude Code's answer to `initialize`, so a process is
// started, asked and closed without a prompt: no turn is spent.
const askIdle = async <T>(
  load: SdkLoader,
  host: Host,
  binary: string,
  ask: (query: SdkQuery) => Promise<T>,
): Promise<T> => {
  const sdk = await load(sdkFolderOf(host));
  const executable = executableOf(binary);
  const warm = await sdk.startup({
    options: {
      cwd: host.home,
      env: { ...host.env },
      ...(executable === undefined ? {} : { pathToClaudeCodeExecutable: executable }),
    },
  });
  const query = warm.query(nothing());
  try {
    return await ask(query);
  } finally {
    query.close();
  }
};

const known = (source: string | undefined): string | undefined =>
  source === undefined || source === "none" ? undefined : source;

export const accountOf = (info: SdkAccount): Account => {
  const key = known(info.apiKeySource);
  const token = known(info.tokenSource);
  const kind = info.apiProvider === "gateway" ? "gateway" : key !== undefined ? "api_key" : "oauth";
  if (key === undefined && token === undefined) {
    return { signed_in: false, detail: "Claude Code found no API key and no sign-in token" };
  }
  return {
    signed_in: true,
    kind,
    detail: key === undefined ? `token from ${token}` : `API key from ${key}`,
  };
};

const modelOf = (model: {
  readonly value: string;
  readonly displayName: string;
  readonly supportedEffortLevels?: readonly string[];
}): Model => ({
  id: model.value,
  label: model.displayName,
  reasoning: LEVELS.filter((level) => model.supportedEffortLevels?.includes(level) === true),
});

const INSTALL_ACTION = `Run \`${SDK_INSTALL}\` on that machine, or device(name).install().`;

// The folder must hold a package that loads and exports what this surface calls; a package.json
// alone is not the SDK.
const LOAD_CHECK = join(import.meta.dir, "load-check.ts");

// What a fresh runner would meet: the package is loaded in a new process, never from this one's
// cache, so a package changed or damaged after an earlier check is judged as it is now. This runs
// in the caller's process, which may be a compiled host (the omo engine) whose process.execPath is
// not bun, so bun comes from bunBinary; core/process/child.ts runs only inside the runner, which is bun.
// The child gets PATH and HOME (a bun shim may need HOME) and nothing else of the caller's env.
const loadsFresh = async (dir: string, bun: () => string): Promise<string | undefined> => {
  let runtime: string;
  try {
    runtime = bun();
  } catch (error) {
    if (!(error instanceof Refusal)) throw error;
    return [error.message, error.body.next_action].filter(Boolean).join(" ");
  }
  const child = Bun.spawn([runtime, LOAD_CHECK, dir], {
    env: { PATH: machineEnv()["PATH"] ?? "", HOME: machineEnv()["HOME"] ?? "" },
    stdin: "ignore",
    stdout: "ignore",
    stderr: "pipe",
  });
  const [stderr, code] = await Promise.all([new Response(child.stderr).text(), child.exited]);
  return code === 0
    ? undefined
    : (stderr
        .trim()
        .split("\n")
        .findLast((line) => line !== "") ?? `exit ${code}`);
};

const usableIn = async (dir: string, bun: () => string): Promise<Usable> => {
  if (!existsSync(join(dir, "package.json"))) {
    return { ok: false, reason: "sdk_not_installed", next_action: INSTALL_ACTION };
  }
  let problem: string | undefined;
  try {
    problem = versionProblem(dir);
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    return {
      ok: false,
      reason: "sdk_unusable",
      next_action: `${error.message}. ${INSTALL_ACTION}`,
    };
  }
  if (problem !== undefined) {
    return {
      ok: false,
      reason: "sdk_version_unsupported",
      next_action: `${problem} ${INSTALL_ACTION}`,
    };
  }
  const failed = await loadsFresh(dir, bun);
  return failed === undefined
    ? { ok: true }
    : { ok: false, reason: "sdk_unusable", next_action: `${failed}. ${INSTALL_ACTION}` };
};

/** `bun` names the runtime the load check starts; tests hand in another. */
export const sdkSurface = (
  load: SdkLoader = importSdk,
  bun: () => string = bunBinary,
): Surface => ({
  id: "sdk",
  label: "Claude Agent SDK",
  capabilities,
  locate: sdkFolderOf,
  usable: (host) => usableIn(sdkFolderOf(host), bun),
  models: (host, binary) =>
    askIdle(load, host, binary, async (query) => (await query.supportedModels()).map(modelOf)),
  account: (host, binary) =>
    askIdle(load, host, binary, async (query) => accountOf(await query.accountInfo())),
  fork: async (source, host) => {
    if (source.session === undefined) {
      throw new Refusal("unsupported", "The source thread has no Claude session to fork yet.", {
        next_action: "Fork once the source thread's first turn has started.",
      });
    }
    const sdk = await load(sdkFolderOf(host));
    const forked = await sdk.forkSession(source.session.id, { dir: source.cwd });
    return { id: forked.sessionId };
  },
  open: (thread) =>
    openSdkConversation(thread, {
      sdk: () => load(folderOfThread(thread)),
      ...(executableOf(thread.binary) === undefined ? {} : { executable: thread.binary }),
    }),
});
