import { projectPath } from "./import-targets.js";

// A bare fetch bypasses the shared deadline, error handling and redaction.
// A seam's own `wire.fetch` is not the global and stays allowed.
const CLIENT = "src/core/primitives/http.ts";
const MESSAGE = "Send HTTP through http() in core/primitives/http.ts, not a bare fetch.";
const GLOBALS = new Set(["globalThis", "Bun", "window", "self"]);

const isGlobalFetch = (callee) =>
  (callee.type === "Identifier" && callee.name === "fetch") ||
  (callee.type === "MemberExpression" &&
    callee.object.type === "Identifier" &&
    GLOBALS.has(callee.object.name) &&
    callee.property.type === "Identifier" &&
    callee.property.name === "fetch");

export default {
  meta: {
    type: "problem",
    docs: { description: "Keep HTTP behind the one client that owns its deadline." },
    schema: [],
  },
  create(context) {
    if (projectPath(context.filename) === CLIENT) return {};
    return {
      CallExpression(node) {
        if (isGlobalFetch(node.callee)) context.report({ node, message: MESSAGE });
      },
    };
  },
};
