import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
const projectPath = (path) => relative(root, path).split(sep).join("/");

// Faces are the files the override in .oxlintrc.json names: the root CLI and src/faces (the
// command line and the HTTP view). Every other module under src/ is internal, reached only through
// ../sdk.ts, and no face is excepted. conformance.ts and import-agy.ts sit outside the override on
// purpose: they are developer tooling run by maintainers, not faces an agent or a person drives
// through the SDK, so they are out of this rule's scope by decision, not by omission.
const face = /^src\/faces\//;
const internal = (path) => path.startsWith("src/") && !face.test(path);

export default {
  meta: {
    type: "problem",
    docs: { description: "Require faces to reach internal modules through the SDK." },
    schema: [],
  },
  create(context) {
    const file = resolve(context.cwd, context.filename);
    const check = (node) => {
      const source = node.source ?? node;
      const specifier = source.value;
      if (typeof specifier !== "string" || (!specifier.startsWith(".") && !isAbsolute(specifier)))
        return;
      const target = resolve(dirname(file), specifier);
      if (internal(projectPath(target)))
        context.report({
          node: source,
          message: `Import through the SDK instead of ${specifier}.`,
        });
    };
    return {
      ImportDeclaration: check,
      ImportExpression: check,
      ExportNamedDeclaration: check,
      ExportAllDeclaration: check,
    };
  },
};
