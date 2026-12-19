import { lstat, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { hasCode, isRecord, isSystemError } from "../../core/disk/files.ts";

// The folders a thread's agent may reach through the host: its cwd and its add_dirs, each by its
// real path. A path the agent names is resolved through every symlink before it is compared, and
// it is compared by whole path segments, so `/work-sibling` is not inside `/work`.

/** The thread's root set: its cwd, then its add_dirs against it, each resolved; missing ones drop. */
export const rootSetOf = async (
  cwd: string,
  add_dirs: readonly string[],
): Promise<readonly string[]> => {
  const resolved = await Promise.all(
    [cwd, ...add_dirs.map((dir) => resolve(cwd, dir))].map((dir) =>
      realpath(dir).catch((error: unknown) => {
        if (isSystemError(error)) return undefined;
        throw error;
      }),
    ),
  );
  return [...new Set(resolved.filter((dir) => dir !== undefined))];
};

/** A system error's code, such as EACCES. */
export const systemCode = (error: Error): string =>
  isRecord(error) && typeof error["code"] === "string" ? error["code"] : error.message;

const segments = (path: string): string[] => path.split(sep).filter((part) => part !== "");

export const within = (root: string, path: string): boolean => {
  const outer = segments(root);
  const inner = segments(path);
  return outer.length <= inner.length && outer.every((part, at) => inner[at] === part);
};

// Writing these changes what runs or what is allowed: git hooks and config, an agent's settings,
// rules and MCP servers, an editor's tasks, CI workflows, direnv.
const GUARDED_FOLDERS = new Set([
  ".git",
  ".github",
  ".husky",
  ".claude",
  ".codex",
  ".gemini",
  ".cursor",
  ".agents",
  ".omo",
  ".vscode",
]);
const GUARDED_FILES = new Set([".mcp.json", ".envrc"]);

export const isGuardedFolder = (part: string): boolean => GUARDED_FOLDERS.has(part.toLowerCase());
export const isGuardedFile = (part: string): boolean => GUARDED_FILES.has(part.toLowerCase());
export const isGuardedSegment = (part: string, isLeaf: boolean): boolean =>
  isGuardedFolder(part) || (isLeaf && isGuardedFile(part));

export type Placed =
  | {
      readonly kind: "inside";
      readonly root: string;
      /** The real path, every existing part resolved. */
      readonly path: string;
      readonly exists: boolean;
      /** Writing it controls execution or approval. */
      readonly guarded: boolean;
    }
  | { readonly kind: "refused"; readonly reason: string };

const refused = (reason: string): Placed => ({ kind: "refused", reason });

const resolutionFailure = (error: unknown): string | undefined => {
  if (hasCode(error, "ENOENT") || hasCode(error, "ENOTDIR")) return undefined;
  if (isSystemError(error)) return `the path cannot be resolved (${systemCode(error)})`;
  throw error;
};

// The real path of the deepest part that exists, with the parts below it that do not.
const resolveExisting = async (
  path: string,
): Promise<{ readonly real: string; readonly missing: string[] } | string> => {
  const missing: string[] = [];
  let probe = path;
  for (;;) {
    try {
      return { real: await realpath(probe), missing };
    } catch (error) {
      const reason = resolutionFailure(error);
      if (reason !== undefined) return reason;
    }
    // Only walk up when both lookups agree that this component is missing.
    try {
      const entry = await lstat(probe);
      return entry.isSymbolicLink()
        ? "a symlink that leads nowhere"
        : "the path changed during resolution";
    } catch (error) {
      const reason = resolutionFailure(error);
      if (reason !== undefined) return reason;
    }
    if (dirname(probe) === probe) return "no part of the path exists";
    missing.unshift(basename(probe));
    probe = dirname(probe);
  }
};

/** Where `path` lands, if it lands inside one of `roots`. */
export const place = async (roots: readonly string[], path: string): Promise<Placed> => {
  if (!isAbsolute(path)) return refused("the path is not absolute");
  const found = await resolveExisting(resolve(path));
  if (typeof found === "string") return refused(found);
  const real = join(found.real, ...found.missing);
  const root = roots.find((candidate) => within(candidate, real));
  if (root === undefined) return refused("the path is outside the thread's folders");
  const below = segments(real).slice(segments(root).length);
  // Compared without case: on a case-insensitive volume `.GIT` is `.git`.
  const lower = below.map((part) => part.toLowerCase());
  const guarded =
    lower.some((part) => GUARDED_FOLDERS.has(part)) || GUARDED_FILES.has(lower.at(-1) ?? "");
  return { kind: "inside", root, path: real, exists: found.missing.length === 0, guarded };
};
