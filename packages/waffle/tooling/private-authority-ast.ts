import * as ast from "typescript/unstable/ast";

export function member(node: ast.Node): { receiver: ast.Expression; name: string } | undefined {
  if (ast.isPropertyAccessExpression(node))
    return { receiver: node.expression, name: node.name.text };
  if (ast.isElementAccessExpression(node) && node.argumentExpression) {
    const key = node.argumentExpression;
    if (ast.isStringLiteral(key)) return { receiver: node.expression, name: key.text };
    if (key.getText() === "Symbol.species" || key.getText() === "Symbol.iterator")
      return { receiver: node.expression, name: key.getText() };
  }
  return undefined;
}

export function unwrap(node: ast.Node): ast.Node {
  if (ast.isAsExpression(node)) return unwrap(node.expression);
  if (ast.isTypeAssertion(node)) return unwrap(node.expression);
  if (ast.isParenthesizedExpression(node)) return unwrap(node.expression);
  if (ast.isNonNullExpression(node)) return unwrap(node.expression);
  return node;
}
