import { relative } from "node:path";
import ts from "typescript-api";
import { member, unwrap } from "./private-authority-ast.ts";
import { intrinsicModules } from "./private-authority-program.ts";

const globalScopes = new Set(["globalThis", "self", "window"]);
const globalMeaning = ts.SymbolFlags.Value | ts.SymbolFlags.Namespace;
type Access = { name: string; receiver?: ts.Expression; optionalReceiver?: boolean };

export function createNativeReferences(checker: ts.TypeChecker, root: string) {
  function ambientIdentifier(node: ts.Identifier, symbol: ts.Symbol): boolean {
    const global = checker.resolveName(node.text, undefined, globalMeaning, false);
    if (!global) return false;
    if (symbol === global) return true;
    if (symbol.flags & ts.SymbolFlags.Alias) return false;
    return Boolean(
      symbol.declarations?.length &&
      symbol.declarations.every(
        (declared) => (ts.getCombinedModifierFlags(declared) & ts.ModifierFlags.Ambient) !== 0,
      ),
    );
  }

  function aliasDeclaration(symbol: ts.Symbol): ts.Declaration | undefined {
    const resolved =
      symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
    const node = resolved.valueDeclaration ?? resolved.declarations?.[0];
    if (node && !Object.hasOwn(intrinsicModules, relative(root, node.getSourceFile().fileName)))
      return node;
  }

  function reference(expression: ts.Node, seen = new Set<ts.Symbol>()): Access | undefined {
    const target = unwrap(expression);
    const access = transportAccess(target);
    const symbol = referenceSymbol(checker, target, access);
    if (!symbol || seen.has(symbol)) return access;
    if (ts.isIdentifier(target) && ambientIdentifier(target, symbol)) return { name: target.text };
    seen.add(symbol);
    const declaration = aliasDeclaration(symbol);
    if (!declaration) return access;
    if (ts.isBindingElement(declaration)) return bindingAccess(declaration) ?? access;
    const initializer = constInitializer(declaration);
    return initializer ? (reference(initializer, seen) ?? access) : access;
  }

  function globalName(access: Access | undefined): string | undefined {
    if (!access?.receiver) return access?.name;
    const seen = new Set<ts.Expression>();
    let scope: Access | undefined = access;
    while (scope?.receiver && !seen.has(scope.receiver)) {
      seen.add(scope.receiver);
      scope = reference(scope.receiver);
      if (!scope || !globalScopes.has(scope.name)) return;
    }
    if (scope && !scope.receiver) return access.name;
  }

  return { reference, globalName };
}

function transportAccess(node: ts.Node): Access | undefined {
  const access = member(node);
  if (!access) return;
  return { ...access, optionalReceiver: ts.isOptionalChain(node) };
}

function referenceSymbol(
  checker: ts.TypeChecker,
  node: ts.Node,
  access: Access | undefined,
): ts.Symbol | undefined {
  if (ts.isIdentifier(node)) return checker.getSymbolAtLocation(node);
  if (ts.isPropertyAccessExpression(node)) return checker.getSymbolAtLocation(node.name);
  if (access?.receiver) return checker.getTypeAtLocation(access.receiver).getProperty(access.name);
}

function constInitializer(node: ts.Declaration): ts.Expression | undefined {
  if (
    ts.isVariableDeclaration(node) &&
    ts.isVariableDeclarationList(node.parent) &&
    node.parent.flags & ts.NodeFlags.Const
  )
    return node.initializer;
}

function bindingAccess(binding: ts.BindingElement): Access | undefined {
  const pattern = binding.parent;
  if (!ts.isObjectBindingPattern(pattern) || binding.dotDotDotToken) return;
  const declaration = pattern.parent;
  if (!ts.isVariableDeclaration(declaration)) return;
  const receiver = constInitializer(declaration);
  const key = binding.propertyName ?? binding.name;
  const property = ts.isComputedPropertyName(key) ? unwrap(key.expression) : key;
  if (ts.isComputedPropertyName(key) && !ts.isStringLiteralLike(property)) return;
  if (receiver && (ts.isIdentifier(property) || ts.isStringLiteralLike(property)))
    return { receiver, name: property.text };
}
