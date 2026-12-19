import { asNumber, asText, hasCode, isSystemError, type Json } from "../../core/disk/files.ts";
import { decide } from "../../driver-kit/approvals.ts";
import type { Preset } from "../../driver-kit/capabilities.ts";
import { ACP_ERRORS } from "./jsonrpc.ts";
import {
  GuardedPathError,
  openWithinFile,
  readFdUtf8,
  writeFdUtf8,
  type StepHook,
} from "./open-within.ts";
import { isGuardedSegment, place, systemCode } from "./roots.ts";
import { refusal as fail, type Served } from "./served.ts";

// fs/read_text_file and fs/write_text_file, answered on the agent's machine inside the thread's
// root set (roots.ts). Only a regular file is read or written, the last part of a path is opened
// without following a symlink, and a write to a file that controls execution or approval counts
// as a `permission` act, which only full-access allows. A refusal is said as a notice; a file's
// content never is.

/** The largest file a read answers; one larger is refused rather than held in memory. */
export const MAX_READ_BYTES = 10 * 1024 * 1024;

export const READ = "fs/read_text_file";
export const WRITE = "fs/write_text_file";

export type FsOptions = { readonly beforeOpen?: StepHook };

const linesOf = (text: string, line: number | undefined, limit: number | undefined): string => {
  if (line === undefined && limit === undefined) return text;
  const lines = text.split(/(?<=\n)/);
  const from = Math.max((line ?? 1) - 1, 0);
  return lines.slice(from, limit === undefined ? undefined : from + Math.max(limit, 0)).join("");
};

// Every failure of the system is an answer to the agent, never an error of the peer's.
const answered = async (method: string, path: string, work: () => Promise<Served>) => {
  try {
    return await work();
  } catch (error) {
    if (["ELOOP", "EISDIR", "ENXIO"].some((code) => hasCode(error, code)))
      return fail(method, path, ACP_ERRORS.invalid_params, "not a regular file");
    if (hasCode(error, "ENOENT"))
      return fail(method, path, ACP_ERRORS.resource_not_found, "no such file");
    if (isSystemError(error))
      return fail(
        method,
        path,
        ACP_ERRORS.invalid_params,
        `the file cannot be used (${systemCode(error)})`,
      );
    throw error;
  }
};

export const readTextFile = async (
  roots: readonly string[],
  params: Json,
  options?: FsOptions,
): Promise<Served> => {
  const path = asText(params["path"]) ?? "";
  const placed = await place(roots, path);
  if (placed.kind === "refused") return fail(READ, path, ACP_ERRORS.invalid_params, placed.reason);
  return answered(READ, path, async () => {
    const fd = await openWithinFile({
      root: placed.root,
      path: placed.path,
      write: false,
      createDirs: false,
      ...(options?.beforeOpen === undefined ? {} : { beforeOpen: options.beforeOpen }),
    });
    const read = readFdUtf8(fd, MAX_READ_BYTES);
    if (!read.ok) return fail(READ, path, ACP_ERRORS.invalid_params, read.reason);
    return {
      result: { content: linesOf(read.text, asNumber(params["line"]), asNumber(params["limit"])) },
    };
  });
};

export const writeTextFile = async (
  roots: readonly string[],
  params: Json,
  preset: Preset,
  options?: FsOptions,
): Promise<Served> => {
  const path = asText(params["path"]) ?? "";
  const content = asText(params["content"]);
  if (content === undefined)
    return fail(WRITE, path, ACP_ERRORS.invalid_params, "content must be a string");
  const placed = await place(roots, path);
  if (placed.kind === "refused") return fail(WRITE, path, ACP_ERRORS.invalid_params, placed.reason);
  const allowGuarded = decide(preset, "permission") === "allow";
  const guardedReason = `the file controls execution or approval, which ${preset} does not allow to change`;
  if (placed.guarded && !allowGuarded)
    return fail(WRITE, path, ACP_ERRORS.invalid_params, guardedReason);
  return answered(WRITE, path, async () => {
    let fd: number;
    try {
      fd = await openWithinFile({
        root: placed.root,
        path: placed.path,
        write: true,
        createDirs: true,
        ...(allowGuarded ? {} : { isGuarded: isGuardedSegment }),
        ...(options?.beforeOpen === undefined ? {} : { beforeOpen: options.beforeOpen }),
      });
    } catch (error) {
      if (error instanceof GuardedPathError)
        return fail(WRITE, path, ACP_ERRORS.invalid_params, guardedReason);
      throw error;
    }
    const written = writeFdUtf8(fd, content);
    return written.ok
      ? { result: {} }
      : fail(WRITE, path, ACP_ERRORS.invalid_params, written.reason);
  });
};
