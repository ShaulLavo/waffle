import * as ast from "typescript/unstable/ast";
import { member, unwrap } from "./private-authority-ast.ts";

interface TransportAnalysis {
  declaration(node: ast.Node, name: string): ast.Node | undefined;
  infer(node: ast.Node): ReadonlySet<string>;
}

function isConstDeclaration(node: ast.VariableDeclaration): boolean {
  const list = node.parent;
  return ast.isVariableDeclarationList(list) && (list.flags & ast.NodeFlags.Const) !== 0;
}

function resolveAlias(
  analysis: TransportAnalysis,
  node: ast.Node,
  seen = new Set<ast.Node>(),
): ast.Node {
  const target = unwrap(node);
  if (!ast.isIdentifier(target) || seen.has(target)) return target;
  seen.add(target);
  const declaration = analysis.declaration(target, target.text);
  if (
    !declaration ||
    !ast.isVariableDeclaration(declaration) ||
    !isConstDeclaration(declaration) ||
    !declaration.initializer
  )
    return target;
  return resolveAlias(analysis, declaration.initializer, seen);
}

type TransportName = "Worker" | "postMessage";

function isAmbientIdentifier(
  node: ast.Node,
  names: readonly string[],
  analysis: TransportAnalysis,
): boolean {
  return (
    ast.isIdentifier(node) && names.includes(node.text) && !analysis.declaration(node, node.text)
  );
}

function isWorkerGlobal(origin: ast.Node, analysis: TransportAnalysis): boolean {
  if (isAmbientIdentifier(origin, workerGlobals, analysis)) return true;
  const access = member(origin);
  return Boolean(
    access &&
    workerGlobals.includes(access.name) &&
    isAmbientIdentifier(resolveAlias(analysis, access.receiver), ["globalThis"], analysis),
  );
}

const workerGlobals = ["globalThis", "self", "window"];

function isUnannotatedMutableAlias(node: ast.Node, analysis: TransportAnalysis): boolean {
  if (!ast.isIdentifier(node)) return false;
  const declaration = analysis.declaration(node, node.text);
  return Boolean(
    declaration &&
    ast.isVariableDeclaration(declaration) &&
    !isConstDeclaration(declaration) &&
    !declaration.type,
  );
}

function isLiveTransportMember(
  receiver: ast.Node,
  property: string,
  name: TransportName,
  analysis: TransportAnalysis,
): boolean {
  if (property !== name) return false;
  const origin = resolveAlias(analysis, receiver);
  if (isWorkerGlobal(origin, analysis)) return true;
  if (name !== "postMessage" || isUnannotatedMutableAlias(origin, analysis)) return false;
  const types = analysis.infer(receiver);
  return types.has("MessagePort") || types.has("RuntimeWorkerHost");
}

function isDestructuredTransport(
  binding: ast.BindingElement,
  name: TransportName,
  analysis: TransportAnalysis,
): boolean {
  const pattern = binding.parent;
  if (!ast.isObjectBindingPattern(pattern) || binding.dotDotDotToken) return false;
  const owner = pattern.parent;
  if (!ast.isVariableDeclaration(owner) || !isConstDeclaration(owner) || !owner.initializer)
    return false;
  const property = binding.propertyName ?? binding.name;
  return (
    property !== undefined &&
    (ast.isIdentifier(property) || ast.isStringLiteral(property)) &&
    isLiveTransportMember(owner.initializer, property.text, name, analysis)
  );
}

function isLiveTransportReference(
  expression: ast.Node,
  name: TransportName,
  analysis: TransportAnalysis,
): boolean {
  const target = resolveAlias(analysis, expression);
  if (isAmbientIdentifier(target, [name], analysis)) return true;
  if (ast.isIdentifier(target)) {
    const binding = analysis.declaration(target, target.text);
    return Boolean(
      binding && ast.isBindingElement(binding) && isDestructuredTransport(binding, name, analysis),
    );
  }
  const access = member(target);
  return Boolean(access && isLiveTransportMember(access.receiver, access.name, name, analysis));
}

export function isLiveTransportCall(
  node: ast.CallExpression | ast.NewExpression,
  callee: ReturnType<typeof member>,
  analysis: TransportAnalysis,
): boolean {
  if (ast.isNewExpression(node))
    return isLiveTransportReference(node.expression, "Worker", analysis);
  if (
    callee &&
    (callee.name === "apply" || callee.name === "construct") &&
    isAmbientIdentifier(resolveAlias(analysis, callee.receiver), ["Reflect"], analysis)
  ) {
    const target = node.arguments[0];
    const name = callee.name === "construct" ? "Worker" : "postMessage";
    return Boolean(target && isLiveTransportReference(target, name, analysis));
  }
  if (callee?.name === "call" || callee?.name === "apply")
    return isLiveTransportReference(callee.receiver, "postMessage", analysis);
  return isLiveTransportReference(node.expression, "postMessage", analysis);
}
