import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Json } from "../core/disk/files.ts";
import type { Preset } from "../driver-kit/capabilities.ts";
import type { Bench } from "./bench.ts";
import { probe, required, startThread, type Kit } from "./clause.ts";

// What A08-FS and A09-TERMINAL share: the agent's request as a script step, fresh folders with a
// file, a folder and a symlink out, and one turn in them under a preset.

export const call = (id: string, method: string, params: Json, wait = true): Json => ({
  send: { id, method, params: { sessionId: "$sessionId", ...params } },
  ...(wait ? {} : { wait: false }),
});

export type Folders = { readonly base: string; readonly work: string; readonly outside: string };

const folders = (): Folders => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "acp-host-")));
  const work = join(base, "work");
  const outside = join(base, "work-outside");
  mkdirSync(work);
  mkdirSync(outside);
  writeFileSync(join(work, "a.txt"), "one\ntwo\nthree\n");
  // A named pipe: a host that read it as a file would wait forever for a writer.
  Bun.spawnSync(["mkfifo", join(work, "pipe")]);
  writeFileSync(join(outside, "secret.txt"), "secret\n");
  symlinkSync(join(outside, "secret.txt"), join(work, "link.txt"));
  return { base, work, outside };
};

// Runs a check in fresh folders and removes them however the check ends.
export const inFolders = async <T>(check: (made: Folders) => Promise<T>): Promise<T> => {
  const made = folders();
  try {
    return await check(made);
  } finally {
    rmSync(made.base, { recursive: true, force: true });
  }
};

export const turnIn = async (
  kit: Kit,
  bench: Bench,
  cwd: string,
  preset: Preset,
): Promise<string> => {
  const thread = await startThread(kit, bench, {
    prompt: probe("host"),
    cwd,
    permission_preset: preset,
  });
  required(await bench.result(thread, "t0001"), `the turn under ${preset}`);
  return thread;
};

export const offered = (kit: Kit): readonly Preset[] =>
  (kit.surface ?? kit.driver).capabilities.presets;

export const V2_NONE =
  "v2 has no client file or terminal methods, and the host declares none on it";
