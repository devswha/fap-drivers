import { accessSync, constants, readdirSync, statSync } from "node:fs";
import { delimiter, dirname } from "node:path";
import type { Env } from "../../driver-kit/contract.ts";
import { isSystemError } from "../disk/files.ts";

const reachable = (look: () => boolean): boolean => {
  try {
    return look();
  } catch (error) {
    if (isSystemError(error)) return false;
    throw error;
  }
};

const usableFile = (path: string): boolean =>
  reachable(() => {
    const stat = statSync(path, { throwIfNoEntry: false });
    if (stat?.isFile() !== true || stat.size === 0) return false;
    accessSync(path, constants.R_OK);
    return true;
  });

const usableDir = (path: string): boolean =>
  reachable(() => {
    if (statSync(path, { throwIfNoEntry: false })?.isDirectory() !== true) return false;
    accessSync(path, constants.R_OK | constants.X_OK);
    return readdirSync(path).length > 0;
  });

const matches = (name: string, pattern: string): boolean =>
  pattern.endsWith("*") ? name.startsWith(pattern.slice(0, -1)) : name === pattern;

export type ChildEnvOptions = {
  /** Names to drop; a trailing `*` matches a prefix. */
  readonly scrub?: readonly string[];
};

/** Whether a child env entry is dropped by scrub patterns or unusable certificate paths. */
export const dropped = (key: string, value: string, scrub: readonly string[]): boolean =>
  scrub.some((pattern) => matches(key, pattern)) ||
  (key === "SSL_CERT_FILE" && !usableFile(value)) ||
  (key === "SSL_CERT_DIR" && !usableDir(value));

const withRuntime = (env: Record<string, string>): Record<string, string> => {
  const runtime = dirname(process.execPath);
  const path = env["PATH"] ?? "";
  if (path.split(delimiter).includes(runtime)) return env;
  return { ...env, PATH: path === "" ? runtime : `${path}${delimiter}${runtime}` };
};

export const childEnv = (env: Env, options: ChildEnvOptions = {}): Record<string, string> => {
  const scrub = options.scrub ?? [];
  const kept: Record<string, string> = Object.create(null);
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined && !dropped(key, value, scrub)) kept[key] = value;
  }
  return withRuntime(kept);
};
