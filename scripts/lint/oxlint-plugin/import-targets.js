import { realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

// What every module a file imports resolves to, as a path from scripts/ (`src/core/disk/files.ts`).
// Both sides are compared as the file system resolves them: a path spelled through a symlink (on
// macOS the temporary folder /var is /private/var) names the same module as its real path. A target
// that does not exist yet resolves through its nearest existing folder.
const real = (path) => {
  try {
    return realpathSync(path);
  } catch {
    const parent = dirname(path);
    return parent === path ? path : join(real(parent), basename(path));
  }
};
const root = real(fileURLToPath(new URL("../../", import.meta.url)));
export const projectPath = (path) => relative(root, real(path)).split(sep).join("/");

// The specifier a source node spells out: a string literal, or a template literal with nothing
// substituted into it. Any other specifier is computed when the file runs, so no rule can tell
// what it reaches.
const spelled = (source) => {
  if (source?.type === "Literal")
    return typeof source.value === "string" ? source.value : undefined;
  if (source?.type === "TemplateLiteral" && source.expressions.length === 0)
    return source.quasis[0]?.value.cooked ?? undefined;
  return undefined;
};

const isRequire = (node) => node.callee.type === "Identifier" && node.callee.name === "require";

// The visitors of a rule that judges each import by where it lands: `onTarget(node, specifier,
// path)` for every spelled specifier that names a file of this project, and `onComputed(node)` for
// an import(), require() or type import() whose specifier is computed, since what it reaches
// cannot be checked.
export const importVisitors = (context, { onTarget, onComputed }) => {
  const file = resolve(context.cwd, context.filename);
  const targetOf = (specifier) => {
    if (specifier.startsWith("file:")) return fileURLToPath(specifier);
    if (specifier.startsWith(".") || isAbsolute(specifier))
      return resolve(dirname(file), specifier);
    return undefined;
  };
  // A static import or export always spells its specifier; one without `from` has none.
  const check = (source, reportComputed) => {
    const specifier = spelled(source);
    if (specifier === undefined) {
      if (source !== undefined) reportComputed?.(source);
      return;
    }
    const target = targetOf(specifier);
    if (target !== undefined) onTarget(source, specifier, projectPath(target));
  };
  return {
    ImportDeclaration: (node) => check(node.source),
    ExportNamedDeclaration: (node) => check(node.source),
    ExportAllDeclaration: (node) => check(node.source),
    ImportExpression: (node) => check(node.source, onComputed),
    TSImportType: (node) => check(node.source, onComputed),
    CallExpression: (node) => {
      if (isRequire(node)) check(node.arguments[0], onComputed);
    },
  };
};
