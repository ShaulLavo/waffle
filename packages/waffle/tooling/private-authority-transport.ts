import { resolve } from "node:path";
import ts from "typescript-api";
import { createNativeReferences } from "./private-authority-references.ts";

/** Function.prototype methods that invoke their receiver, so `postMessage.call(...)` is a send. */
const reflectiveInvocationNames: ReadonlySet<string> = new Set(["call", "apply"]);
const portTypes = ["MessagePort", "Worker", "DedicatedWorkerGlobalScope"];
const hostTypes = [
  ["browser/worker.ts", "RuntimeWorkerHost"],
  ["thread/guest-worker.ts", "GuestWorkerHost"],
] as const;

function resolveReceiverTypes(
  program: ts.Program,
  checker: ts.TypeChecker,
  root: string,
): ts.Type[] {
  const types: ts.Type[] = [];
  for (const name of portTypes) {
    const symbol = checker.resolveName(name, undefined, ts.SymbolFlags.Type, false);
    if (symbol) types.push(checker.getDeclaredTypeOfSymbol(symbol));
  }
  for (const [path, name] of hostTypes) {
    const source = program.getSourceFile(resolve(root, path));
    const module = source && checker.getSymbolAtLocation(source);
    const symbol =
      module && checker.getExportsOfModule(module).find((entry) => entry.name === name);
    if (symbol) types.push(checker.getDeclaredTypeOfSymbol(symbol));
  }
  return types;
}

export function createTransportCheck(program: ts.Program, checker: ts.TypeChecker, root: string) {
  const references = createNativeReferences(checker, root);
  const receiverTypes = resolveReceiverTypes(program, checker, root);

  function isLiveReference(
    expression: ts.Node,
    name: "Worker" | "postMessage",
    optionalCall = false,
  ): boolean {
    const access = references.reference(expression);
    if (references.globalName(access) === name) return true;
    if (name !== "postMessage" || access?.name !== name || !access.receiver) return false;
    const type = checker.getTypeAtLocation(access.receiver);
    const receiverType =
      access.optionalReceiver || optionalCall ? checker.getNonNullableType(type) : type;
    if (receiverType.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.Never))
      return false;
    return receiverTypes.some((receiver) => checker.isTypeAssignableTo(receiverType, receiver));
  }

  return (node: ts.CallExpression | ts.NewExpression): boolean => {
    if (ts.isNewExpression(node)) return isLiveReference(node.expression, "Worker");
    const access = references.reference(node.expression);
    if (
      access?.receiver &&
      access.name === "construct" &&
      references.globalName(references.reference(access.receiver)) === "Reflect"
    ) {
      const target = node.arguments[0];
      return Boolean(target && isLiveReference(target, "Worker"));
    }
    if (access?.receiver && reflectiveInvocationNames.has(access.name)) {
      if (references.globalName(references.reference(access.receiver)) === "Reflect") {
        const target = node.arguments[0];
        return Boolean(target && isLiveReference(target, "postMessage"));
      }
      return isLiveReference(access.receiver, "postMessage");
    }
    return isLiveReference(node.expression, "postMessage", ts.isCallChain(node));
  };
}
