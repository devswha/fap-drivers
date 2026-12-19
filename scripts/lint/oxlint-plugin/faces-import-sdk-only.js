import { importVisitors } from "./import-targets.js";

// Faces are the files the override in .oxlintrc.json names: the root CLI and src/faces (the
// command line and the HTTP view). Every other module under src/ is internal, reached only through
// ../sdk.ts, and no face is excepted. conformance.ts and import-agy.ts sit outside the override on
// purpose: they are developer tooling run by maintainers, not faces an agent or a person drives
// through the SDK, so they are out of this rule's scope by decision, not by omission.
export default {
  meta: {
    type: "problem",
    docs: { description: "Require faces to reach internal modules through the SDK." },
    schema: [],
  },
  create: (context) =>
    importVisitors(context, {
      onTarget: (node, specifier, path) => {
        if (path.startsWith("src/") && !path.startsWith("src/faces/"))
          context.report({ node, message: `Import through the SDK instead of ${specifier}.` });
      },
      onComputed: (node) =>
        context.report({
          node,
          message: "Import through the SDK by a specifier written out, not one computed here.",
        }),
    }),
};
