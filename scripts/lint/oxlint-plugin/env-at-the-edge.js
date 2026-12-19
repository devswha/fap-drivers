import { projectPath } from "./import-targets.js";

// Code between these edges receives the settings' environment or an individual value.
const EDGES = [
  "src/core/env-secrets/",
  "src/conformance/",
  // The runner process's own input: argv, its pipe and its environment.
  "src/core/turn-runner/runner-input.ts",
  // Bridge processes a driver starts.
  "src/bridges/hc-terminal.ts",
  "src/drivers/t3code/bridge.ts",
  // disk/ comes before env-secrets/ in the owner order; its follower keeps only PATH for `tail`.
  "src/core/disk/tail.ts",
];
const MESSAGE =
  "Read the environment at the edge: take settings.env or machineEnv() from core/env-secrets/machine-env.ts.";

export default {
  meta: {
    type: "problem",
    docs: { description: "Keep process.env read at the edge, not in the middle." },
    schema: [],
  },
  create(context) {
    const path = projectPath(context.filename);
    if (path.endsWith(".test.ts") || EDGES.some((edge) => path.startsWith(edge))) return {};
    return {
      MemberExpression(node) {
        if (
          node.object.type === "Identifier" &&
          node.object.name === "process" &&
          node.property.type === "Identifier" &&
          node.property.name === "env" &&
          !node.computed
        )
          context.report({ node, message: MESSAGE });
      },
    };
  },
};
