// Bun's typed consistent-return permits mixing effect returns with bare returns
// in a void function. Keep the stronger project contract, including executors.
const effectOnly = (fn) => {
  const result = fn.returnType?.typeAnnotation;
  if (result?.type === "TSVoidKeyword") return true;
  if (
    result?.type === "TSTypeReference" &&
    result.typeName?.name === "Promise" &&
    result.typeArguments?.params?.[0]?.type === "TSVoidKeyword"
  )
    return true;
  return (
    fn.parent?.type === "NewExpression" &&
    fn.parent.callee?.name === "Promise" &&
    fn.parent.arguments[0] === fn
  );
};
// Track fallthrough separately from bare returns. Only inspect statements in
// the current function; a nested callback has its own return contract.
const NEXT = 1,
  BARE = 2,
  VALUE = 4,
  BREAK = 8;
function sequence(statements, tail = NEXT) {
  return statements.reduceRight((rest, statement) => {
    const flow = exits(statement);
    return (flow & ~NEXT) | (flow & NEXT ? rest : 0);
  }, tail);
}
function exits(node) {
  switch (node?.type) {
    case "ThrowStatement":
      return 0;
    case "BreakStatement":
      return BREAK;
    case "ReturnStatement":
      return node.argument ? VALUE : BARE;
    case "BlockStatement":
      return sequence(node.body);
    case "IfStatement":
      return exits(node.consequent) | exits(node.alternate);
    case "SwitchStatement": {
      let tail = NEXT,
        paths = node.cases.some((c) => !c.test) ? 0 : NEXT;
      for (const branch of node.cases.toReversed()) {
        tail = sequence(branch.consequent, tail);
        paths |= tail;
      }
      return (paths & ~BREAK) | (paths & BREAK ? NEXT : 0);
    }
    case "TryStatement": {
      const end = exits(node.finalizer);
      const body = exits(node.block) | (node.handler ? exits(node.handler.body) : 0);
      return (end & ~NEXT) | (end & NEXT ? body : 0);
    }
    case "ForStatement":
    case "WhileStatement":
    case "ForInStatement":
    case "ForOfStatement":
    case "DoWhileStatement":
      return NEXT | (exits(node.body) & (VALUE | BARE));
    default:
      return NEXT;
  }
}
export default {
  meta: { type: "problem" },
  create(context) {
    function check(node) {
      if (!effectOnly(node) || node.body?.type !== "BlockStatement") return;
      const paths = exits(node.body);
      if (paths & VALUE && paths & (NEXT | BARE))
        context.report({
          node,
          message:
            "Do not mix value returns with bare returns or fallthrough in effect-only functions.",
        });
    }
    return {
      FunctionDeclaration: check,
      FunctionExpression: check,
      ArrowFunctionExpression: check,
    };
  },
};
