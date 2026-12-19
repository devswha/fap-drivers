import { constants } from "node:fs";
import { mkdir, open } from "node:fs/promises";
import { dirname } from "node:path";
import { asNumber, asText, hasCode, isSystemError, type Json } from "../../core/files.ts";
import { decide } from "../../driver/approvals.ts";
import type { Preset } from "../../driver/capabilities.ts";
import { ACP_ERRORS } from "./jsonrpc.ts";
import { place, systemCode } from "./roots.ts";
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

// O_NONBLOCK: opening a FIFO must not wait for its other end before the file is refused (for a
// write with no reader the open fails ENXIO; with one, the descriptor is checked before any byte).
const OPEN_READ = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const OPEN_WRITE =
  constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK;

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

export const readTextFile = async (roots: readonly string[], params: Json): Promise<Served> => {
  const path = asText(params["path"]) ?? "";
  const placed = await place(roots, path);
  if (placed.kind === "refused") return fail(READ, path, ACP_ERRORS.invalid_params, placed.reason);
  if (!placed.exists) return fail(READ, path, ACP_ERRORS.resource_not_found, "no such file");
  return answered(READ, path, async () => {
    const file = await open(placed.path, OPEN_READ);
    try {
      const stat = await file.stat();
      if (!stat.isFile()) return fail(READ, path, ACP_ERRORS.invalid_params, "not a regular file");
      if (stat.size > MAX_READ_BYTES)
        return fail(
          READ,
          path,
          ACP_ERRORS.invalid_params,
          `too large to read (over ${MAX_READ_BYTES} bytes)`,
        );
      const text = await file.readFile("utf8");
      return {
        result: { content: linesOf(text, asNumber(params["line"]), asNumber(params["limit"])) },
      };
    } finally {
      await file.close();
    }
  });
};

export const writeTextFile = async (
  roots: readonly string[],
  params: Json,
  preset: Preset,
): Promise<Served> => {
  const path = asText(params["path"]) ?? "";
  const content = asText(params["content"]);
  if (content === undefined)
    return fail(WRITE, path, ACP_ERRORS.invalid_params, "content must be a string");
  const placed = await place(roots, path);
  if (placed.kind === "refused") return fail(WRITE, path, ACP_ERRORS.invalid_params, placed.reason);
  if (placed.guarded && decide(preset, "permission") !== "allow")
    return fail(
      WRITE,
      path,
      ACP_ERRORS.invalid_params,
      `the file controls execution or approval, which ${preset} does not allow to change`,
    );
  return answered(WRITE, path, async () => {
    if (!placed.exists) await mkdir(dirname(placed.path), { recursive: true });
    const file = await open(placed.path, OPEN_WRITE);
    try {
      if (!(await file.stat()).isFile())
        return fail(WRITE, path, ACP_ERRORS.invalid_params, "not a regular file");
      await file.truncate(0);
      await file.writeFile(content, "utf8");
      return { result: {} };
    } finally {
      await file.close();
    }
  });
};
