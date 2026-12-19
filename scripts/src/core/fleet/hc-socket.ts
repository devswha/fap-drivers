// Where herdr-core's socket is: HC_SOCKET, then herdr-core's config file, then the runtime and
// state folders of the session, each read from the environment it is handed.
import { existsSync, readFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { join } from "node:path";
import type { Env } from "../../driver-kit/contract.ts";
import { asText, isRecord } from "../disk/files.ts";

const realHome = ((): string => {
  try {
    if (typeof process.getuid === "function") {
      const uid = String(process.getuid());
      const passwd = readFileSync("/etc/passwd", "utf8");
      for (const line of passwd.split("\n")) {
        const cols = line.split(":");
        if (cols[2] === uid && cols[5]) return cols[5];
      }
    }
  } catch {
    // Fall back to userInfo / OS homedir below.
  }
  try {
    const info = userInfo();
    const darwinHome = process.platform === "darwin" ? join("/Users", info.username) : undefined;
    if (darwinHome !== undefined && existsSync(darwinHome)) return darwinHome;
    return info.homedir;
  } catch {
    return homedir();
  }
})();

const nonEmpty = (value: string | undefined): string | undefined => {
  const trimmed = value?.trim();
  return trimmed === undefined || trimmed === "" ? undefined : trimmed;
};

const expandHome = (target: string, home: string): string =>
  target === "~" ? home : target.startsWith("~/") ? join(home, target.slice(2)) : target;

const isUnderHome = (path: string, home: string): boolean => {
  const prefix = home.endsWith("/") ? home : `${home}/`;
  return path === home || path.startsWith(prefix);
};

const defaultHome = (env: Env): string => nonEmpty(env["HOME"]) ?? homedir();

const configSocket = (env: Env, home: string): string | undefined => {
  if (nonEmpty(env["HC_SESSION"]) !== undefined) return undefined;
  const configHome = nonEmpty(env["XDG_CONFIG_HOME"]) ?? join(home, ".config");
  try {
    const raw = readFileSync(join(configHome, "herdr-core", "config.toml"), "utf8");
    const parsed: unknown = Bun.TOML.parse(raw);
    if (!isRecord(parsed)) return undefined;
    const socket = nonEmpty(asText(parsed["socket"]));
    return socket === undefined ? undefined : expandHome(socket, home);
  } catch {
    return undefined;
  }
};

export const hcSocketCandidates = (env: Env, home = defaultHome(env)): string[] => {
  const explicit = nonEmpty(env["HC_SOCKET"]);
  if (explicit !== undefined) return [expandHome(explicit, home)];
  const configured = configSocket(env, home);
  if (configured !== undefined) return [configured];

  const session = nonEmpty(env["HC_SESSION"]) ?? "default";
  const isRealHome = home === realHome;
  const candidates: string[] = [];

  const xdgRuntime = nonEmpty(env["XDG_RUNTIME_DIR"]);
  if (xdgRuntime !== undefined && (isRealHome || isUnderHome(xdgRuntime, home))) {
    candidates.push(join(xdgRuntime, "herdr-core", `${session}.sock`));
  } else if (
    isRealHome &&
    nonEmpty(env["XDG_STATE_HOME"]) === undefined &&
    typeof process.getuid === "function"
  ) {
    candidates.push(join("/run/user", String(process.getuid()), "herdr-core", `${session}.sock`));
  }

  const stateHome = nonEmpty(env["XDG_STATE_HOME"]) ?? join(home, ".local", "state");
  candidates.push(join(stateHome, "herdr-core", session, `${session}.sock`));
  return candidates;
};

export const hcSocketPath = (env: Env, home = defaultHome(env)): string =>
  hcSocketCandidates(env, home)[0] ??
  join(home, ".local", "state", "herdr-core", "default", "default.sock");

export const existingHcSocket = (env: Env, home = defaultHome(env)): string | undefined =>
  hcSocketCandidates(env, home).find((path) => existsSync(path));
