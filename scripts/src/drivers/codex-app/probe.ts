import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  watch,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type { Host, Usable } from "../../driver-kit/contract.ts";
import type { Clock } from "../../driver-kit/rpc-answers.ts";
import { asText, isRecord } from "../../core/disk/files.ts";
import { storedJson } from "../../core/redaction/publication.ts";
import { HANDSHAKE_MS, ownTarget, withServer } from "./client.ts";
import { hostSetting } from "../../core/primitives/host-names.ts";
import { stateFolder } from "../../core/env-secrets/folders.ts";

// Whether a codex binary serves the app-server protocol at all, asked once per binary: a codex
// too old for it, or another program under that name, is skipped at create instead of failing a
// first turn. Each binary's answer is kept in a file of its own under the state folder, named by
// what the binary is on disk, so answers for different binaries never overwrite each other.

const probeDir = (host: Host): string =>
  join(
    host.state_dir ?? hostSetting(host.env, "FAP_DRIVERS_STATE") ?? stateFolder(host.home),
    "probes",
    "codex-app-server",
  );

const identity = (binary: string): string | undefined => {
  try {
    const real = realpathSync(binary);
    const { size, mtimeMs } = statSync(real);
    return `${real}:${size}:${mtimeMs}`;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }
};

export const probeFile = (host: Host, key: string): string =>
  join(probeDir(host), `${new Bun.CryptoHasher("sha256").update(key).digest("hex")}.json`);

const usableOf = (value: unknown): Usable | undefined => {
  if (!isRecord(value)) return undefined;
  if (value["ok"] === true) return { ok: true };
  const reason = asText(value["reason"]);
  const next_action = asText(value["next_action"]);
  if (value["ok"] !== false || reason === undefined) return undefined;
  return next_action === undefined ? { ok: false, reason } : { ok: false, reason, next_action };
};

const kept = (file: string, key: string): Usable | undefined => {
  if (!existsSync(file)) return undefined;
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
    return isRecord(parsed) && parsed["key"] === key ? usableOf(parsed["usable"]) : undefined;
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
};

const handshake = async (host: Host, binary: string, clock: Clock): Promise<Usable> => {
  try {
    await withServer(ownTarget(binary, host.env, host.home), clock, () => Promise.resolve());
    return { ok: true };
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    return { ok: false, reason: "handshake_failed", next_action: error.message };
  }
};

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ESRCH") return false;
    throw error;
  }
};

// Resolves once `file` holds an answer for `key` or `claim` is gone, or when `clock` says the
// handshake deadline passed; watched, never polled.
const answered = (file: string, claim: string, key: string, clock: Clock): Promise<void> => {
  const { promise, resolve } = Promise.withResolvers<void>();
  const stop = new AbortController();
  const settled = (): boolean => kept(file, key) !== undefined || !existsSync(claim);
  const watcher = watch(dirname(file), () => {
    if (settled()) stop.abort();
  });
  stop.signal.addEventListener("abort", () => {
    watcher.close();
    resolve();
  });
  void clock.sleep(HANDSHAKE_MS * 2, stop.signal).then(() => stop.abort());
  if (settled()) stop.abort();
  return promise;
};

const handshakeAndKeep = async (
  host: Host,
  binary: string,
  key: string,
  clock: Clock,
): Promise<Usable> => {
  const file = probeFile(host, key);
  const usable = await handshake(host, binary, clock);
  const next = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
  writeFileSync(next, storedJson(file, { key, usable }));
  renameSync(next, file);
  return usable;
};

// What a claim file says: its holder's pid when written, and whether it outlived the time a holder
// can take (a handshake is bounded, so an older claim is abandoned whatever its pid now names).
// Undefined when the claim is gone, which is how a holder ends.
const heldClaim = (claim: string): { holder?: number; stale: boolean } | undefined => {
  try {
    const holder = Number(readFileSync(claim, "utf8"));
    const stale = Date.now() - statSync(claim).mtimeMs > HANDSHAKE_MS * 2;
    return Number.isInteger(holder) && holder > 0 ? { holder, stale } : { stale };
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }
};

// One process at a time asks a binary, across processes: the claim file is created exclusively,
// and a process that finds it waits for the holder's answer instead of asking too. A claim whose
// holder died, or that is older than a holder can take, is taken over; one not yet written is a
// holder starting, so it is waited on.
const probeAndKeep = async (
  host: Host,
  binary: string,
  key: string,
  clock: Clock,
): Promise<Usable> => {
  const file = probeFile(host, key);
  const claim = `${file}.claim`;
  mkdirSync(probeDir(host), { recursive: true });
  for (;;) {
    const known = kept(file, key);
    if (known !== undefined) return known;
    try {
      writeFileSync(claim, String(process.pid), { flag: "wx" });
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
      const held = heldClaim(claim);
      if (held === undefined) continue;
      if (held.stale || (held.holder !== undefined && !alive(held.holder)))
        rmSync(claim, { force: true });
      else await answered(file, claim, key, clock);
      continue;
    }
    try {
      return await handshakeAndKeep(host, binary, key, clock);
    } finally {
      rmSync(claim, { force: true });
    }
  }
};

// Checks of one binary in one state folder that overlap in this process share one handshake.
const inFlight = new Map<string, Promise<Usable>>();

/** `app-server-own`'s usable check: one handshake per binary identity, then the kept answer. */
export const ownUsable =
  (clock: Clock) =>
  async (host: Host, binary: string): Promise<Usable> => {
    const key = identity(binary);
    if (key === undefined) {
      return { ok: false, reason: "not_located", next_action: `No file at ${binary}.` };
    }
    const file = probeFile(host, key);
    const known = kept(file, key);
    if (known !== undefined) return known;
    const running = inFlight.get(file);
    if (running !== undefined) return running;
    const probing = probeAndKeep(host, binary, key, clock).finally(() => inFlight.delete(file));
    inFlight.set(file, probing);
    return probing;
  };
