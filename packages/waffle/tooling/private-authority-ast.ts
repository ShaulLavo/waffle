import ast from "typescript-api";

export function member(node: ast.Node): { receiver: ast.Expression; name: string } | undefined {
  if (ast.isPropertyAccessExpression(node))
    return { receiver: node.expression, name: node.name.text };
  if (ast.isElementAccessExpression(node) && node.argumentExpression) {
    const key = node.argumentExpression;
    if (ast.isStringLiteral(key) || ast.isNoSubstitutionTemplateLiteral(key))
      return { receiver: node.expression, name: key.text };
    if (key.getText() === "Symbol.species" || key.getText() === "Symbol.iterator")
      return { receiver: node.expression, name: key.getText() };
  }
  return undefined;
}

function wrappedExpression(node: ast.Node): ast.Expression | undefined {
  if (
    ast.isAsExpression(node) ||
    ast.isTypeAssertionExpression(node) ||
    ast.isParenthesizedExpression(node) ||
    ast.isNonNullExpression(node)
  )
    return node.expression;
}

export function unwrap(node: ast.Node): ast.Node {
  const expression = wrappedExpression(node);
  return expression ? unwrap(expression) : node;
}
