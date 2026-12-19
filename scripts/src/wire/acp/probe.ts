import {
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { hasCode, isRecord, type Json } from "../../core/disk/files.ts";
import type { Host } from "../../driver-kit/contract.ts";
import type { AcpVersion } from "./capabilities.ts";
import { readInitialize, type Initialized } from "./negotiate.ts";
import { oneshot } from "./oneshot.ts";
import { hostSetting } from "../../core/primitives/host-names.ts";
import { stateFolder } from "../../core/env-secrets/folders.ts";

// The probe asks an ACP agent `initialize` and nothing else: no session opens and no sign-in
// starts, so a probe stays passive. Its answer is kept per binary (path, size, mtime) and spec
// under `<state>/probes/acp`, and a command with no stable identity, such as one started through
// `npx`, keeps its answer for a day.

const LAUNCHERS = /^(npx|bunx|pnpx|uvx|pipx|yarn|pnpm|npm|deno)$/;
export const UNSTABLE_TTL_MS = 24 * 60 * 60 * 1_000;

/** The binary's identity, or undefined for one that runs a different agent over time. */
export const stableIdentity = (binary: string): string | undefined =>
  LAUNCHERS.test(basename(binary)) ? undefined : identityOf(binary);

export type ProbeCommand = {
  readonly argv: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  /** What the spec says of this agent, so an edited spec asks again. */
  readonly spec: string;
};

const stateDir = (host: Host): string =>
  host.state_dir ?? hostSetting(host.env, "FAP_DRIVERS_STATE") ?? stateFolder(host.home);

const identityOf = (binary: string): string | undefined => {
  try {
    const real = realpathSync(binary);
    const { size, mtimeMs } = statSync(real);
    return `${real}:${size}:${mtimeMs}`;
  } catch (error) {
    if (hasCode(error, "ENOENT")) return undefined;
    throw error;
  }
};

export const probeDigest = (text: string): string =>
  new Bun.CryptoHasher("sha256").update(text).digest("hex");

export type KeptProbe = { readonly key: string; readonly at: number; readonly answer: Json };

export const readKeptProbe = (file: string): KeptProbe | undefined => {
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (!isRecord(parsed) || typeof parsed["key"] !== "string" || typeof parsed["at"] !== "number")
      return undefined;
    return isRecord(parsed["answer"])
      ? { key: parsed["key"], at: parsed["at"], answer: parsed["answer"] }
      : undefined;
  } catch (error) {
    if (hasCode(error, "ENOENT") || error instanceof SyntaxError) return undefined;
    throw error;
  }
};

export const writeKeptProbe = (file: string, kept: KeptProbe): void => {
  mkdirSync(dirname(file), { recursive: true });
  const stage = `${file}.${process.pid}`;
  writeFileSync(stage, `${JSON.stringify(kept)}\n`);
  renameSync(stage, file);
};

/** What the agent at `binary` answers `initialize` on `version`, asked once and then kept. */
export const probeAgent = async (
  host: Host,
  binary: string,
  command: ProbeCommand,
  version: AcpVersion,
  refresh: boolean,
): Promise<Initialized> => {
  // A package runner (npx, bunx, uvx...) is a stable binary that fetches a different agent over
  // time, so what it runs has no stable identity: its answer is kept for a day only.
  const identity = stableIdentity(binary);
  const key = `${version}\n${identity ?? binary}\n${command.spec}`;
  const file = join(stateDir(host), "probes", "acp", `${probeDigest(key)}.json`);
  const kept = refresh ? undefined : readKeptProbe(file);
  const fresh =
    kept !== undefined &&
    kept.key === key &&
    (identity !== undefined || Date.now() - kept.at < UNSTABLE_TTL_MS);
  if (fresh) return readInitialize(kept.answer);
  const [answer = {}] = await oneshot(command, version, host.home);
  writeKeptProbe(file, { key, at: Date.now(), answer });
  return readInitialize(answer);
};
