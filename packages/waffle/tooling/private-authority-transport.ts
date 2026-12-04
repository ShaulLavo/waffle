import * as ast from "typescript/unstable/ast";
import { member, wrappedExpression } from "./private-authority-ast.ts";

interface TransportAnalysis {
  declaration(node: ast.Node, name: string): ast.Node | undefined;
  infer(node: ast.Node): ReadonlySet<string>;
  typeNames(node: ast.TypeNode): ReadonlySet<string>;
}

function isConstDeclaration(node: ast.VariableDeclaration): boolean {
  const list = node.parent;
  return ast.isVariableDeclarationList(list) && (list.flags & ast.NodeFlags.Const) !== 0;
}

function constInitializer(node: ast.Node, analysis: TransportAnalysis): ast.Node | undefined {
  if (!ast.isIdentifier(node)) return;
  const declaration = analysis.declaration(node, node.text);
  if (declaration && ast.isVariableDeclaration(declaration) && isConstDeclaration(declaration))
    return declaration.initializer;
}

function* referenceChain(expression: ast.Node, analysis: TransportAnalysis): Iterable<ast.Node> {
  const seen = new Set<ast.Node>();
  let node: ast.Node | undefined = expression;
  while (node && !seen.has(node)) {
    seen.add(node);
    yield node;
    node = wrappedExpression(node) ?? constInitializer(node, analysis);
  }
}

function resolveAlias(analysis: TransportAnalysis, node: ast.Node): ast.Node {
  let target = node;
  for (const reference of referenceChain(node, analysis)) target = reference;
  return target;
}

type TransportName = "Worker" | "postMessage";

function ambientIdentifier(node: ast.Node, analysis: TransportAnalysis): string | undefined {
  if (ast.isIdentifier(node) && !analysis.declaration(node, node.text)) return node.text;
}

function ambientName(origin: ast.Node, analysis: TransportAnalysis): string | undefined {
  const access = member(origin);
  if (!access) return ambientIdentifier(origin, analysis);

  let receiver: ast.Node = access.receiver;
  const seen = new Set<ast.Node>();
  while (!seen.has(receiver)) {
    seen.add(receiver);
    const scope = resolveAlias(analysis, receiver);
    const global = ambientIdentifier(scope, analysis);
    if (global === "globalThis" || global === "self") return access.name;
    const qualifier = member(scope);
    if (!qualifier || !["globalThis", "self"].includes(qualifier.name)) return;
    receiver = qualifier.receiver;
  }
}

const workerGlobals = ["globalThis", "self", "window"];

function isWorkerGlobal(origin: ast.Node, analysis: TransportAnalysis): boolean {
  const name = ambientName(origin, analysis);
  return name !== undefined && workerGlobals.includes(name);
}

function hasPortType(types: ReadonlySet<string>): boolean {
  return types.has("MessagePort") || types.has("RuntimeWorkerHost");
}

function declaredType(node: ast.Node, analysis: TransportAnalysis): ast.TypeNode | undefined {
  if (ast.isAsExpression(node) || ast.isTypeAssertion(node)) return node.type;
  if (!ast.isIdentifier(node)) return;
  const declaration = analysis.declaration(node, node.text);
  if (
    declaration &&
    (ast.isVariableDeclaration(declaration) || ast.isParameterDeclaration(declaration))
  )
    return declaration.type;
}

function hasDeclaredPortType(receiver: ast.Node, analysis: TransportAnalysis): boolean {
  for (const reference of referenceChain(receiver, analysis)) {
    const type = declaredType(reference, analysis);
    if (type && hasPortType(analysis.typeNames(type))) return true;
  }
  return false;
}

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
  if (name !== "postMessage") return false;
  if (isUnannotatedMutableAlias(origin, analysis)) return hasDeclaredPortType(receiver, analysis);
  return hasPortType(analysis.infer(receiver));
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
  if (ast.isIdentifier(target)) {
    if (ambientIdentifier(target, analysis) === name) return true;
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
    ambientName(resolveAlias(analysis, callee.receiver), analysis) === "Reflect"
  ) {
    const target = node.arguments[0];
    const name = callee.name === "construct" ? "Worker" : "postMessage";
    return Boolean(target && isLiveTransportReference(target, name, analysis));
  }
  if (callee?.name === "call" || callee?.name === "apply")
    return isLiveTransportReference(callee.receiver, "postMessage", analysis);
  return isLiveTransportReference(node.expression, "postMessage", analysis);
}
