import { existsSync, readFileSync, statSync } from "node:fs";
import type { Readable, Writable } from "node:stream";
import { isAbsolute, join, resolve } from "node:path";
import type { Env, Host } from "../../driver-kit/contract.ts";
import { asText, isRecord } from "../../core/disk/files.ts";
import { hostSetting } from "../../core/primitives/host-names.ts";
import { configPath } from "../../core/env-secrets/folders.ts";

// The Claude Agent SDK is not a dependency of the skill: it is loaded at run time from the
// folder $FAP_DRIVERS_CLAUDE_SDK names, else from ~/.config/fap-drivers/node_modules. The types
// below are the part of its API the sdk surface uses; tests/claude-sdk-types.test.ts checks
// them against the real package.

export const SDK_PACKAGE = "@anthropic-ai/claude-agent-sdk";
export const SDK_PIN = "0.3.332";
export const SDK_ENV = "FAP_DRIVERS_CLAUDE_SDK";
export const SDK_INSTALL = `bun add --cwd ~/.config/fap-drivers ${SDK_PACKAGE}@${SDK_PIN}`;
/**
 * The versions this surface accepts: the pin it was recorded and tested against, and later patch
 * and minor releases of the same 0.x line, whose query, forkSession and startup keep their shape.
 */
export const SDK_RANGE = `>=${SDK_PIN} <0.4.0`;

export type Uuid = `${string}-${string}-${string}-${string}-${string}`;

export type SdkUserMessage = {
  readonly type: "user";
  readonly message: { readonly role: "user"; readonly content: string };
  readonly parent_tool_use_id: null;
  readonly uuid: Uuid;
  readonly priority?: "next";
};

export type SdkPermission =
  | { readonly behavior: "allow"; readonly updatedInput: Record<string, unknown> }
  | { readonly behavior: "deny"; readonly message: string };

export type SdkSpawnOptions = {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd?: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly signal: AbortSignal;
};

export type ExitListener = (code: number | null, signal: NodeJS.Signals | null) => void;
export type ErrorListener = (error: Error) => void;

export type SdkSpawned = {
  readonly stdin: Writable;
  readonly stdout: Readable;
  readonly killed: boolean;
  readonly exitCode: number | null;
  kill(signal: NodeJS.Signals): boolean;
  on(event: "exit", listener: ExitListener): void;
  on(event: "error", listener: ErrorListener): void;
  once(event: "exit", listener: ExitListener): void;
  once(event: "error", listener: ErrorListener): void;
  off(event: "exit", listener: ExitListener): void;
  off(event: "error", listener: ErrorListener): void;
};

export type SdkEffort = "low" | "medium" | "high" | "xhigh" | "max";

export type SdkOptions = {
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly model?: string;
  readonly effort?: SdkEffort;
  readonly resume?: string;
  readonly additionalDirectories?: string[];
  readonly systemPrompt?: {
    readonly type: "preset";
    readonly preset: "claude_code";
    readonly append?: string;
  };
  readonly outputFormat?: {
    readonly type: "json_schema";
    readonly schema: Record<string, unknown>;
  };
  readonly permissionMode?: "bypassPermissions" | "auto" | "acceptEdits" | "default";
  readonly allowDangerouslySkipPermissions?: boolean;
  readonly canUseTool?: (
    toolName: string,
    input: Record<string, unknown>,
    options: { readonly signal: AbortSignal },
  ) => Promise<SdkPermission>;
  readonly pathToClaudeCodeExecutable?: string;
  readonly extraArgs?: Record<string, string | null>;
  readonly stderr?: (data: string) => void;
  readonly forwardSubagentText?: boolean;
  readonly spawnClaudeCodeProcess?: (options: SdkSpawnOptions) => SdkSpawned;
};

export type SdkModel = {
  readonly value: string;
  readonly displayName: string;
  readonly supportedEffortLevels?: readonly string[];
};

export type SdkAccount = {
  readonly email?: string;
  readonly tokenSource?: string;
  readonly apiKeySource?: string;
  readonly apiProvider?: string;
};

export type SdkQuery = AsyncIterable<unknown> & {
  readonly interrupt: () => Promise<unknown>;
  readonly setModel: (model?: string) => Promise<void>;
  readonly applyFlagSettings: (settings: {
    readonly effortLevel?: SdkEffort | null;
  }) => Promise<void>;
  readonly supportedModels: () => Promise<readonly SdkModel[]>;
  readonly accountInfo: () => Promise<SdkAccount>;
  readonly close: () => void;
};

export type SdkWarm = {
  readonly query: (prompt: AsyncIterable<SdkUserMessage>) => SdkQuery;
  readonly close: () => void;
};

export type ClaudeSdk = {
  readonly query: (params: {
    readonly prompt: AsyncIterable<SdkUserMessage>;
    readonly options?: SdkOptions;
  }) => SdkQuery;
  readonly forkSession: (
    sessionId: string,
    options?: { readonly dir?: string },
  ) => Promise<{ readonly sessionId: string }>;
  readonly startup: (params?: { readonly options?: SdkOptions }) => Promise<SdkWarm>;
};

/** Imports the package in `dir`; tests hand the surface another one. */
export type SdkLoader = (dir: string) => Promise<ClaudeSdk>;

// `cancelAsyncMessage` drops a queued user message by uuid. The SDK has it at run time but does
// not declare it, so it is looked up on each query and its absence is not an error.
export const cancelOf = (query: SdkQuery): ((uuid: string) => Promise<unknown>) | undefined => {
  const cancel: unknown = Reflect.get(query, "cancelAsyncMessage");
  return typeof cancel === "function"
    ? (uuid) => Promise.resolve(Reflect.apply(cancel, query, [uuid]))
    : undefined;
};

export const sdkFolder = (env: Env, home: string): string => {
  const named = hostSetting(env, SDK_ENV);
  if (named !== undefined && named !== "") return isAbsolute(named) ? named : resolve(named);
  return configPath(home, "node_modules", SDK_PACKAGE);
};

export const sdkFolderOf = (host: Host): string => sdkFolder(host.env, host.home);

/** The version the package in `dir` declares; undefined when its manifest names none. */
const sdkVersion = (dir: string): string | undefined => {
  const parsed: unknown = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
  return isRecord(parsed) ? asText(parsed["version"]) : undefined;
};

const sdkEntry = (dir: string): string | undefined => {
  const manifest = join(dir, "package.json");
  if (!existsSync(manifest)) return undefined;
  const parsed: unknown = JSON.parse(readFileSync(manifest, "utf8"));
  const main = isRecord(parsed) ? asText(parsed["main"]) : undefined;
  const entry = main === undefined ? undefined : join(dir, main);
  return entry !== undefined && existsSync(entry) ? entry : undefined;
};

export const isFolder = (path: string): boolean =>
  statSync(path, { throwIfNoEntry: false })?.isDirectory() === true;

const isSdk = (value: unknown): value is ClaudeSdk =>
  isRecord(value) &&
  typeof value["query"] === "function" &&
  typeof value["forkSession"] === "function" &&
  typeof value["startup"] === "function";

const loaded = new Map<string, Promise<ClaudeSdk>>();

/** Why the package in `dir` is outside the supported range, or undefined when it is inside. */
export const versionProblem = (dir: string): string | undefined => {
  const version = sdkVersion(dir) ?? "no version";
  return Bun.semver.satisfies(version, SDK_RANGE)
    ? undefined
    : `Found ${version}; this surface takes ${SDK_RANGE}.`;
};

export class UnsupportedSdk extends Error {}

// A cached load is reused only while the package still names the same entry file with the same
// content, so a package removed or repaired in place is looked at again.
export const importSdk: SdkLoader = async (dir) => {
  const entry = sdkEntry(dir);
  if (entry === undefined) throw new Error(`${dir} holds no ${SDK_PACKAGE} package`);
  const problem = versionProblem(dir);
  if (problem !== undefined) throw new UnsupportedSdk(problem);
  // Keyed by the entry's content: the runtime also caches an import by its specifier.
  const version = Bun.hash(readFileSync(entry)).toString(36);
  const key = `${entry}?v=${version}`;
  const known = loaded.get(key);
  if (known !== undefined) return await known;
  const loading = (async () => {
    const module: unknown = await import(key);
    if (!isSdk(module)) throw new Error(`${entry} does not export query, forkSession and startup`);
    return module;
  })();
  loaded.set(key, loading);
  loading.catch(() => loaded.delete(key));
  return await loading;
};
