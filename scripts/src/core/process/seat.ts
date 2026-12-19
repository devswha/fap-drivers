import { Database } from "bun:sqlite";
import { existsSync, readFileSync, readdirSync, renameSync, writeFileSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { hasCode, isRecord } from "../disk/files.ts";
import type { RunnerLock } from "./lock.ts";

// Supersession and runner admission use the same transaction. Only the winner publishes
// a file: the rename keeps its identity readable even to older, lock-free readers.
export const claimSeat = (dir: string, generation: number, owner: RunnerLock): boolean => {
  const parent = dirname(dir);
  const state = basename(parent) === "threads" ? dirname(parent) : dir;
  const db = new Database(join(state, "writers.sqlite"), { create: true });
  try {
    db.exec("PRAGMA busy_timeout=10000");
    return db
      .transaction(() => {
        const path = join(dir, `runner.${generation}.seat.json`);
        if (existsSync(path)) return false;
        const latest = Math.max(
          0,
          ...readdirSync(dir).map((name) => Number(/^runner\.(\d+)\.json$/.exec(name)?.[1] ?? 0)),
        );
        if (latest !== generation) return false;
        let lock: unknown;
        try {
          lock = JSON.parse(readFileSync(join(dir, `runner.${generation}.json`), "utf8"));
        } catch (error) {
          if (hasCode(error, "ENOENT")) return false;
          throw error;
        }
        if (!isRecord(lock) || lock["released_at"] !== undefined) return false;
        // A reserved generation is seated by the runner its launcher started; one a runner
        // claimed itself (a direct start or a retake) only by that runner.
        if (lock["pid"] !== undefined && lock["pid"] !== owner.pid) return false;
        const draft = `${path}.${Bun.randomUUIDv7()}.tmp`;
        try {
          writeFileSync(draft, JSON.stringify(owner));
          renameSync(draft, path);
        } finally {
          rmSync(draft, { force: true });
        }
        return true;
      })
      .immediate();
  } finally {
    db.close();
  }
};
