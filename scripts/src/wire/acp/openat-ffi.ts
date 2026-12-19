import { dlopen, FFIType, ptr, read } from "bun:ffi";
import { constants as fsConstants, readlinkSync } from "node:fs";
import { constants as osConstants } from "node:os";

// POSIX *at syscall bindings and kernel fd path resolution (sisyphuslabs/omo-harness-skill#195).
// On Darwin arm64 (Apple Silicon), variadic C functions (openat, fcntl) read `...` arguments from
// the stack rather than registers x3-x7, so we bind 5 padding u64 register slots on darwin/arm64.

const IS_DARWIN = process.platform === "darwin";
const IS_DARWIN_ARM64 = IS_DARWIN && process.arch === "arm64";
const LIBC_PATH = IS_DARWIN ? "libSystem.B.dylib" : "libc.so.6";
const F_GETPATH = 50;
const MAX_PATH_BYTES = 1024;
const cloexecDesc = Object.getOwnPropertyDescriptor(fsConstants, "O_CLOEXEC")?.value;
export const O_CLOEXEC =
  typeof cloexecDesc === "number" ? cloexecDesc : IS_DARWIN ? 0x1000000 : 0x80000;

const ERRNO_CODES = new Map<number, string>(
  Object.entries(osConstants.errno).map(([name, num]) => [num, name]),
);

const errnoSymbolName = (): string => {
  const prefix = String.fromCharCode(95, 95);
  return IS_DARWIN ? `${prefix}error` : `${prefix}errno_location`;
};

const libcCommon = dlopen(LIBC_PATH, {
  open: { args: [FFIType.cstring, FFIType.i32], returns: FFIType.i32 },
  mkdirat: { args: [FFIType.i32, FFIType.cstring, FFIType.i32], returns: FFIType.i32 },
});

const errnoFn = dlopen(LIBC_PATH, {
  [errnoSymbolName()]: { args: [], returns: FFIType.ptr },
});

const openatFixed = IS_DARWIN_ARM64
  ? undefined
  : dlopen(LIBC_PATH, {
      openat: {
        args: [FFIType.i32, FFIType.cstring, FFIType.i32, FFIType.i32],
        returns: FFIType.i32,
      },
    });

const fcntlFixed =
  IS_DARWIN && !IS_DARWIN_ARM64
    ? dlopen(LIBC_PATH, {
        fcntl: { args: [FFIType.i32, FFIType.i32, FFIType.ptr], returns: FFIType.i32 },
      })
    : undefined;

const vaFns = IS_DARWIN_ARM64
  ? dlopen(LIBC_PATH, {
      openat: {
        args: [
          FFIType.i32,
          FFIType.cstring,
          FFIType.i32,
          FFIType.u64,
          FFIType.u64,
          FFIType.u64,
          FFIType.u64,
          FFIType.u64,
          FFIType.i32,
        ],
        returns: FFIType.i32,
      },
      fcntl: {
        args: [
          FFIType.i32,
          FFIType.i32,
          FFIType.u64,
          FFIType.u64,
          FFIType.u64,
          FFIType.u64,
          FFIType.u64,
          FFIType.u64,
          FFIType.ptr,
        ],
        returns: FFIType.i32,
      },
    })
  : undefined;

export const errnoNow = (): number => {
  const getter = errnoFn.symbols[errnoSymbolName()];
  const location = getter?.();
  return location === undefined || location === null ? 0 : read.i32(location, 0);
};

export type PosixError = Error & {
  readonly code: string;
  readonly errno: number;
  readonly syscall: string;
};

export const posixError = (syscall: string, err: number, path: string): PosixError => {
  const code = ERRNO_CODES.get(err) ?? `ERRNO_${err}`;
  const error = new Error(`${code}: ${syscall} failed on ${path}`);
  return Object.assign(error, { code, errno: err, syscall });
};

const cstr = (text: string): Uint8Array => Buffer.from(`${text}\0`, "utf8");

export const callOpenat = (dirfd: number, name: string, flags: number, mode: number): number =>
  vaFns !== undefined
    ? vaFns.symbols.openat(dirfd, cstr(name), flags, 0, 0, 0, 0, 0, mode)
    : (openatFixed?.symbols.openat(dirfd, cstr(name), flags, mode) ?? -1);

const dirFlags = (cloexec: boolean): number =>
  fsConstants.O_RDONLY |
  fsConstants.O_DIRECTORY |
  fsConstants.O_NOFOLLOW |
  (cloexec ? O_CLOEXEC : 0);

export const openDirAt = (dirfd: number, name: string, cloexec: boolean, path: string): number => {
  const fd = callOpenat(dirfd, name, dirFlags(cloexec), 0);
  if (fd < 0) throw posixError("openat", errnoNow(), path);
  return fd;
};

export const openRootFd = (root: string, cloexec: boolean): number => {
  const fd = libcCommon.symbols.open(cstr(root), dirFlags(cloexec));
  if (fd < 0) throw posixError("open", errnoNow(), root);
  return fd;
};

export const mkdirAt = (dirfd: number, name: string, path: string): void => {
  const rc = libcCommon.symbols.mkdirat(dirfd, cstr(name), 0o777);
  if (rc === 0) return;
  const err = errnoNow();
  if (err === osConstants.errno.EEXIST) return;
  throw posixError("mkdirat", err, path);
};

/** Real kernel path behind an open directory fd (Darwin `F_GETPATH`, Linux `/proc/self/fd`). */
export const pathOfFd = (fd: number): string => {
  if (!IS_DARWIN) return readlinkSync(`/proc/self/fd/${fd}`);
  const buf = Buffer.alloc(MAX_PATH_BYTES);
  const rc =
    vaFns !== undefined
      ? vaFns.symbols.fcntl(fd, F_GETPATH, 0, 0, 0, 0, 0, 0, ptr(buf))
      : (fcntlFixed?.symbols.fcntl(fd, F_GETPATH, ptr(buf)) ?? -1);
  if (rc < 0) throw posixError("fcntl", errnoNow(), String(fd));
  const end = buf.indexOf(0);
  return buf.subarray(0, end === -1 ? buf.length : end).toString("utf8");
};
