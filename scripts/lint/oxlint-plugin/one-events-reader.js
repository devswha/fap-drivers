import { projectPath } from "./import-targets.js";

// events.ndjson holds raw lines an agent wrote; only these files read it, so every reader above
// them gets lines that went through the one sanitizing parse in transcript.ts.
const READERS = new Set([
  "src/core/events/transcript.ts",
  "src/core/create/import-agy-source.ts",
  "src/core/events/event-append.ts",
]);
const READS = new Set(["readFileSync", "readFile", "readOptional", "readText"]);
const MESSAGE = "Read events.ndjson through core/events/transcript.ts, not directly.";

const calleeName = (callee) => {
  if (callee.type === "Identifier") return callee.name;
  if (callee.type !== "MemberExpression" || callee.property.type !== "Identifier") return undefined;
  const objectName = callee.object.type === "Identifier" ? callee.object.name : "";
  return `${objectName}.${callee.property.name}`;
};
const isRead = (node) => {
  const name = calleeName(node.callee);
  return name !== undefined && (READS.has(name) || name === "Bun.file");
};
// The log's path: eventsFile(...), or an "events.ndjson" literal anywhere inside an expression
// (a join under any name, a template, a nested call), so no spelling of the call hides it.
const FUNCTIONS = new Set(["ArrowFunctionExpression", "FunctionExpression", "FunctionDeclaration"]);
const isLogPath = (node) => {
  if (node === null || typeof node !== "object") return false;
  if (node.type === "Literal") return node.value === "events.ndjson";
  if (node.type === "TemplateElement") return node.value.cooked.includes("events.ndjson");
  if (node.type === "CallExpression" && calleeName(node.callee) === "eventsFile") return true;
  if (FUNCTIONS.has(node.type)) return false;
  return Object.entries(node).some(
    ([key, value]) =>
      key !== "parent" && (Array.isArray(value) ? value.some(isLogPath) : isLogPath(value)),
  );
};

export default {
  meta: {
    type: "problem",
    docs: { description: "Keep events.ndjson read by its one sanitizing reader." },
    schema: [],
  },
  create(context) {
    if (READERS.has(projectPath(context.filename))) return {};
    // A path kept in a variable counts once the same file reads any file at all.
    const aliases = [];
    let reads = false;
    return {
      CallExpression(node) {
        if (!isRead(node)) return;
        reads = true;
        if (node.arguments.some(isLogPath)) context.report({ node, message: MESSAGE });
      },
      VariableDeclarator(node) {
        if (isLogPath(node.init) && !(node.init.type === "CallExpression" && isRead(node.init)))
          aliases.push(node);
      },
      "Program:exit"() {
        if (reads) for (const node of aliases) context.report({ node, message: MESSAGE });
      },
    };
  },
};
