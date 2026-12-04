import { relative } from "node:path";
import ts from "typescript-api";
import { member, unwrap } from "./private-authority-ast.ts";
import { intrinsicModules } from "./private-authority-program.ts";

const globalScopes = new Set(["globalThis", "self", "window"]);
const globalMeaning = ts.SymbolFlags.Value | ts.SymbolFlags.Namespace;
type Access = { name: string; receiver?: ts.Expression };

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
    if (!ts.isIdentifier(target)) return member(target);
    const symbol = checker.getSymbolAtLocation(target);
    if (!symbol || seen.has(symbol)) return;
    if (ambientIdentifier(target, symbol)) return { name: target.text };
    seen.add(symbol);
    const declaration = aliasDeclaration(symbol);
    if (!declaration) return;
    if (ts.isBindingElement(declaration)) return bindingAccess(declaration);
    const initializer = constInitializer(declaration);
    if (initializer) return reference(initializer, seen);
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
  const property = binding.propertyName ?? binding.name;
  if (receiver && (ts.isIdentifier(property) || ts.isStringLiteralLike(property)))
    return { receiver, name: property.text };
}
