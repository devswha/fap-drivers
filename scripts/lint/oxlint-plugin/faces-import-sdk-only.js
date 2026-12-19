import { realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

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
const projectPath = (path) => relative(root, real(path)).split(sep).join("/");

// Faces are the files the override in .oxlintrc.json names: the root CLI and src/faces (the
// command line and the HTTP view). Every other module under src/ is internal, reached only through
// ../sdk.ts, and no face is excepted. conformance.ts and import-agy.ts sit outside the override on
// purpose: they are developer tooling run by maintainers, not faces an agent or a person drives
// through the SDK, so they are out of this rule's scope by decision, not by omission.
const face = /^src\/faces\//;
const internal = (path) => path.startsWith("src/") && !face.test(path);

// The specifier a source node spells out: a string literal, or a template literal with nothing
// substituted into it. Any other specifier is computed when the face runs, so no rule can tell
// what it reaches.
const spelled = (source) => {
  if (source?.type === "Literal")
    return typeof source.value === "string" ? source.value : undefined;
  if (source?.type === "TemplateLiteral" && source.expressions.length === 0)
    return source.quasis[0]?.value.cooked ?? undefined;
  return undefined;
};

const isRequire = (node) => node.callee.type === "Identifier" && node.callee.name === "require";

export default {
  meta: {
    type: "problem",
    docs: { description: "Require faces to reach internal modules through the SDK." },
    schema: [],
  },
  create(context) {
    const file = resolve(context.cwd, context.filename);
    const targetOf = (specifier) => {
      if (specifier.startsWith("file:")) return fileURLToPath(specifier);
      if (specifier.startsWith(".") || isAbsolute(specifier))
        return resolve(dirname(file), specifier);
      return undefined;
    };
    // A static import or export always spells its specifier; one without `from` has none.
    const check = (source) => {
      const specifier = spelled(source);
      const target = specifier === undefined ? undefined : targetOf(specifier);
      if (target !== undefined && internal(projectPath(target)))
        context.report({
          node: source,
          message: `Import through the SDK instead of ${specifier}.`,
        });
    };
    // import(), require() and the type import() take any expression: one that is not spelled out
    // is refused, since what it reaches cannot be checked.
    const checkDynamic = (source) => {
      if (source === undefined || spelled(source) !== undefined) check(source);
      else
        context.report({
          node: source,
          message: "Import through the SDK by a specifier written out, not one computed here.",
        });
    };
    return {
      ImportDeclaration: (node) => check(node.source),
      ExportNamedDeclaration: (node) => check(node.source),
      ExportAllDeclaration: (node) => check(node.source),
      ImportExpression: (node) => checkDynamic(node.source),
      TSImportType: (node) => checkDynamic(node.source),
      CallExpression: (node) => {
        if (isRequire(node)) checkDynamic(node.arguments[0]);
      },
    };
  },
};
