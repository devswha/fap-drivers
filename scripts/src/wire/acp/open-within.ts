import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  ftruncateSync,
  readSync,
  writeSync,
} from "node:fs";
import { constants as osConstants } from "node:os";
import { relative, sep } from "node:path";
import { hasCode } from "../../core/disk/files.ts";
import {
  callOpenat,
  errnoNow,
  mkdirAt,
  O_CLOEXEC,
  openDirAt,
  openRootFd,
  pathOfFd,
  posixError,
} from "./openat-ffi.ts";
import { within } from "./roots.ts";

export { pathOfFd } from "./openat-ffi.ts";
export type { PosixError } from "./openat-ffi.ts";

// Kernel-anchored fs and terminal path walk (sisyphuslabs/omo-harness-skill#195): walks every path segment from an opened root
// directory fd via openat(O_NOFOLLOW | O_DIRECTORY) and mkdirat, never re-walking string paths
// after place() checked roots. Guarded-name checks run per component in lowercase so
// case-insensitive APFS volumes cannot bypass `.git` / `.omo` / `.mcp.json` via mixed case.

/** Raised when a walk encounters a guarded component (case-insensitively). */
export class GuardedPathError extends Error {}

export type GuardedCheck = (segment: string, isLeaf: boolean) => boolean;
export type StepHook = (at: string) => void | Promise<void>;

const relativeSegments = (root: string, path: string): string[] => {
  const rel = relative(root, path);
  if (rel === "") return [];
  const parts = rel.split(sep);
  if (parts.some((p) => p === "" || p === "." || p === "..")) {
    throw posixError("openat", osConstants.errno.EINVAL, path);
  }
  return parts;
};

const walkDirs = async (options: {
  readonly root: string;
  readonly parents: readonly string[];
  readonly createDirs: boolean;
  readonly inheritLeaf: boolean;
  readonly isGuarded?: GuardedCheck;
  readonly beforeOpen?: StepHook;
}): Promise<number> => {
  const { root, parents, createDirs, inheritLeaf, isGuarded, beforeOpen } = options;
  await beforeOpen?.(root);
  let curFd = openRootFd(root, parents.length > 0 || !inheritLeaf);
  try {
    let soFar = root;
    for (let i = 0; i < parents.length; i += 1) {
      const part = parents[i];
      if (part === undefined) continue;
      soFar = `${soFar}${sep}${part}`;
      if (isGuarded?.(part, false)) throw new GuardedPathError(part);
      await beforeOpen?.(soFar);
      const cloexec = i < parents.length - 1 || !inheritLeaf;
      let nextFd: number;
      try {
        nextFd = openDirAt(curFd, part, cloexec, soFar);
      } catch (error) {
        if (!createDirs || !hasCode(error, "ENOENT")) throw error;
        mkdirAt(curFd, part, soFar);
        nextFd = openDirAt(curFd, part, cloexec, soFar);
      }
      closeSync(curFd);
      curFd = nextFd;
    }
    return curFd;
  } catch (error) {
    closeSync(curFd);
    throw error;
  }
};

/** Opens `path` anchored inside `root` using component-by-component `openat`/`mkdirat`. */
export const openWithinFile = async (options: {
  readonly root: string;
  readonly path: string;
  readonly write: boolean;
  readonly createDirs: boolean;
  readonly isGuarded?: GuardedCheck;
  readonly beforeOpen?: StepHook;
}): Promise<number> => {
  const { root, path, write, createDirs, isGuarded, beforeOpen } = options;
  const parts = relativeSegments(root, path);
  const leaf = parts.pop();
  if (leaf === undefined) throw posixError("openat", osConstants.errno.EISDIR, path);
  const dirFd = await walkDirs({
    root,
    parents: parts,
    createDirs,
    inheritLeaf: false,
    ...(isGuarded === undefined ? {} : { isGuarded }),
    ...(beforeOpen === undefined ? {} : { beforeOpen }),
  });
  try {
    if (isGuarded?.(leaf, true)) throw new GuardedPathError(leaf);
    await beforeOpen?.(path);
    if (!within(root, pathOfFd(dirFd))) throw posixError("openat", osConstants.errno.ELOOP, path);
    const flags = write
      ? fsConstants.O_WRONLY |
        fsConstants.O_CREAT |
        fsConstants.O_NOFOLLOW |
        fsConstants.O_NONBLOCK |
        O_CLOEXEC
      : fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK | O_CLOEXEC;
    const fd = callOpenat(dirFd, leaf, flags, write ? 0o666 : 0);
    if (fd < 0) throw posixError("openat", errnoNow(), path);
    return fd;
  } finally {
    closeSync(dirFd);
  }
};

/** Opens directory `path` anchored inside `root`, verifying the resulting fd's real kernel path. */
export const openWithinDir = async (options: {
  readonly root: string;
  readonly path: string;
  readonly inherit?: boolean;
  readonly within: (root: string, candidate: string) => boolean;
  readonly beforeOpen?: StepHook;
}): Promise<number> => {
  const { root, path, inherit = false, within: isWithin, beforeOpen } = options;
  const parts = relativeSegments(root, path);
  const dirFd = await walkDirs({
    root,
    parents: parts,
    createDirs: false,
    inheritLeaf: inherit,
    ...(beforeOpen === undefined ? {} : { beforeOpen }),
  });
  try {
    const resolved = pathOfFd(dirFd);
    if (!isWithin(root, resolved)) throw posixError("openat", osConstants.errno.ELOOP, path);
    return dirFd;
  } catch (error) {
    closeSync(dirFd);
    throw error;
  }
};

export const readFdUtf8 = (
  fd: number,
  maxBytes: number,
):
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly reason: string } => {
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) return { ok: false, reason: "not a regular file" };
    if (stat.size > maxBytes)
      return { ok: false, reason: `too large to read (over ${maxBytes} bytes)` };
    const buf = Buffer.allocUnsafe(stat.size);
    let offset = 0;
    while (offset < stat.size) {
      const n = readSync(fd, buf, offset, stat.size - offset, null);
      if (n === 0) break;
      offset += n;
    }
    return { ok: true, text: buf.subarray(0, offset).toString("utf8") };
  } finally {
    closeSync(fd);
  }
};

export const writeFdUtf8 = (
  fd: number,
  content: string,
): { readonly ok: true } | { readonly ok: false; readonly reason: string } => {
  try {
    if (!fstatSync(fd).isFile()) return { ok: false, reason: "not a regular file" };
    ftruncateSync(fd, 0);
    const buf = Buffer.from(content, "utf8");
    let offset = 0;
    while (offset < buf.length) {
      offset += writeSync(fd, buf, offset, buf.length - offset);
    }
    return { ok: true };
  } finally {
    closeSync(fd);
  }
};
