import { existsSync, readdirSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import ast from "typescript-api";
import { createAuthorityProgram, intrinsicModules } from "./private-authority-program.ts";
import { member, unwrap } from "./private-authority-ast.ts";
import { createTransportCheck } from "./private-authority-transport.ts";

/** Same-realm guest code can replace builtins after Worker initialization. */
export interface AuthorityFinding {
  file: string;
  line: number;
  scope: string;
  rule:
    | "mutable-builtin"
    | "mutable-getter"
    | "private-iteration"
    | "species"
    | "native-conversion"
    | "authority-global";
  expression: string;
}

// Capture modules run before guests. Other trusted implementations run only in
// the page/service realm. Reexports do not make their methods guest-reachable.
// New modules are NOT implicitly excluded.
const trustedModules: Readonly<Record<string, string>> = {
  ...intrinsicModules,
  "memory/graphics-retention.ts": "Private page ticket issuance, never a guest implementation.",
  "browser/display/service-readers.ts":
    "Page/service-only counted incarnation ownership, never guest authority.",
  "browser/display/launch-retention.ts":
    "Page-only ticket provenance and allocation receipt lifetime.",
  "browser/gpu/access.ts": "Service-only irreversible grant lease and synchronous frames.",
  "browser/gpu/command-reader.ts":
    "Service-only physical reader admission, never imported by guests.",
  "browser/display/owner.ts": "Page-only display, grant and service lifecycle owner.",
  "browser/gpu/service.ts": "Dedicated GPU service, never a guest implementation.",
  "browser/gpu/service-worker.ts": "Dedicated GPU service entry, never a guest implementation.",
  "browser/gpu/surfaces.ts": "Dedicated service-owned native canvases and devices.",
  "browser/gpu/scheduler.ts": "Dedicated resumable service scheduler.",
  "browser/gpu/replay.ts": "Dedicated service replay and terminal native resource ownership.",
  "browser/gpu/completions.ts": "Dedicated service completion and pending operation ownership.",
  "browser/gpu/buffers.ts": "Dedicated native buffer mapping owner.",
  "browser/gpu/metadata.ts": "Dedicated native C output projection.",
  "browser/gpu/handles.ts": "Dedicated native GPU object table.",
  "browser/gpu/lowering.ts": "Dedicated native descriptor lowering.",
  "browser/gpu/codec.ts": "Service-only schema decoder and encoder.",
  "browser/command-owner.ts":
    "Page-only runtime-keyed command-owner channel and trusted Preview 1 launchers.",
  "browser/process-broker/fork-precommit.ts":
    "Page-only precommit FORK_EXEC target resolution and prepared-target cache.",
  "proc/start-command.ts": "Page-only lazy installed command entry.",
  "proc/command-options.ts": "Page-only validation and snapshot of host command inputs.",
  "browser/run-command.ts": "Page-only command root and I/O ownership.",
  "browser/command-input.ts": "Page-only stream and stdin relay consumer.",
  "proc/command.ts": "Trusted page-command data contract, not imported by the guest bootstrap.",
  "proc/command-runner.ts": "Page-only trusted command execution and physical task ownership.",
  "proc/owner/kernel-lane.ts": "Process-owner Worker only: its authority lane on the VFS kernel.",
  "proc/owner/backing.ts":
    "Page and dedicated process-owner Worker only; guests import only its types.",
  "proc/owner/service.ts": "Process-owner Worker only: its turns never run guest code.",
  "proc/owner/doorbell.ts": "Process-owner Worker only: its doorbell scan never runs guest code.",
  "proc/owner/wake.ts": "Process-owner Worker only: its untimed waits and lost-wake backstop tick.",
  "proc/owner/pipe-directory.ts": "Process-owner Worker only: its pipe registrations by id.",
  "proc/owner/pipe-fence.ts": "Process-owner Worker only: its named-pipe registration fence.",
  "proc/owner/spawn.ts": "Process-owner Worker spawn turns; guests import only its request type.",
  "proc/owner/host-spawn.ts":
    "Page-side spawn producer for command roots, not imported by the guest bootstrap.",
  "proc/owner/spawn-validate.ts":
    "Process-owner Worker spawn request validation helpers; guests never import it.",
  "proc/owner/host-tty.ts":
    "Process-owner Worker host-held PTY master bridge; guests never import it.",
  "proc/owner/guest-tty.ts":
    "Process-owner Worker guest TTY dispatch helpers; guests never import it.",
  "proc/owner/sigchld.ts":
    "Process-owner Worker SIGCHLD, zero-window auto-reap, and startup receipt owner; guests never import it.",
  "proc/owner/timers.ts":
    "Process-owner Worker ITIMER_REAL and POSIX timer store; guests never import it.",
  "proc/owner/exact-stage.ts":
    "Process-owner Worker exact-table spawn staging; guests never import it.",
  "proc/owner/fork.ts":
    "Process-owner Worker fork reserve/cancel/exit/exec turns; guests never import it.",
  "proc/owner/signals.ts":
    "Process-owner Worker signal and exec-commit turns; guests never import it.",
  "proc/owner/groups.ts":
    "Process-owner Worker process-group and session turns; guests never import it.",
  "proc/owner/stop.ts":
    "Process-owner Worker logical job-control stop/continue state; guests never import it.",
  "proc/owner/threads.ts":
    "Process-owner Worker thread membership and start permits; guests never import it.",
  "proc/owner/thread-spawns.ts":
    "Process-owner Worker thread-spawn reservations held under tickets; guests never import it.",
  "proc/tty/discipline.ts": "Process-owner Worker TTY line discipline; guests never import it.",
  "proc/tty/controller.ts":
    "Process-owner Worker TTY controller and slot authority; guests never import it.",
  "proc/tty/caller.ts": "Process-owner Worker TTY caller identity; guests never import it.",
  "proc/tty/waiters.ts": "Process-owner Worker TTY parked-waiter records; guests never import it.",
  "proc/command-stdio.ts": "Page-only asynchronous descriptor I/O for trusted host callbacks.",
  "proc/supervisor.ts": "Page-owned supervisor, not imported by the guest bootstrap.",
  "proc/supervisor/authorization.ts":
    "Page-owned signal and job authorization probes, not imported by the guest bootstrap.",
  "proc/supervisor/helpers.ts":
    "Page-owned supervisor helpers, not imported by the guest bootstrap.",
  "proc/supervisor/retirement.ts": "Page-owned exit confirmation and physical consumer retirement.",
  "proc/supervisor/spawn-finalizer.ts":
    "Page-owned one-shot spawn finalizer state machine, not imported by the guest bootstrap.",
  "proc/table.ts": "Page-owned process table, not imported by the guest bootstrap.",
  "proc/registry.ts": "Page-owned process registry, not imported by the guest bootstrap.",
  "proc/bindings.ts":
    "Page-owned VFS executable binding store, not imported by the guest bootstrap.",
  "core/preview1-abi.ts":
    "Page-owned static Preview 1 ABI inventory, not imported by the guest bootstrap.",
  "proc/supervisor/worker-broker-helpers.ts":
    "Page-owned worker-broker helpers, not imported by the guest bootstrap.",
  "proc/worker-broker.ts": "Page-owned message broker, not imported by the guest bootstrap.",
  "proc/node-wasi.ts": "Trusted Node embedding adapter, not imported by the guest bootstrap.",
  "vfs/worker/kernel-worker.ts":
    "VFS kernel runs in its dedicated trusted Worker, not the guest realm.",
  "vfs/engine.ts": "VFS engine owned by the dedicated kernel Worker.",
  "vfs/transport/kernel-dispatcher.ts":
    "Kernel side of guest lanes, run only by the kernel Worker.",
  "vfs/diskfs/idb-disk.ts": "IndexedDB storage used only by the dedicated kernel Worker.",
  "vfs/diskfs/opfs-disk.ts": "OPFS storage used only by the dedicated kernel Worker.",
  "thread/runtime-owner.ts": "Page-only aggregate ledger and Worker lifecycle owner.",
  "thread/service-worker.ts": "Dedicated canonical service Worker, never a guest realm.",
  "thread/service.ts": "Canonical asynchronous service, never imported by guest bootstrap.",
};

interface PayloadException {
  file: string;
  scope: string;
  rule: AuthorityFinding["rule"];
  expression: string;
  reason: string;
}

// Exact expression + owning function, never a whole-file escape hatch. Changes
// here require a payload provenance explanation in docs/private-authority.md.
export const payloadExceptions: readonly PayloadException[] = [
  {
    file: "browser/worker.ts",
    scope: "bootstrapAllocated.output",
    rule: "mutable-getter",
    expression: "data.buffer",
    reason: "Output bytes supplied by guest-owned WASM memory, not process control memory.",
  },
  {
    file: "browser/worker.ts",
    scope: "bootstrapAllocated.write",
    rule: "mutable-getter",
    expression: "data.length",
    reason: "Guest terminal output bytes, not private process or filesystem state.",
  },
  {
    file: "browser/worker.ts",
    scope: "bootstrapAllocated.post",
    rule: "mutable-getter",
    expression: "data.length",
    reason: "Guest stdout/stderr bytes, not a private process control buffer.",
  },
  {
    file: "browser/runtime-terminals.ts",
    scope: "createRuntimeTerminalCodec.import.write",
    rule: "mutable-builtin",
    expression: "chunks.reduce((size, bytes) => size + bytes.length, 0)",
    reason: "Guest terminal iovecs and numeric byte counting only.",
  },
  {
    file: "browser/runtime-terminals.ts",
    scope: "createRuntimeTerminalCodec.import.write",
    rule: "mutable-builtin",
    expression: "new Uint8Array(total)",
    reason: "Fresh outbound terminal payload; no private input to the constructor.",
  },
  {
    file: "browser/runtime-terminals.ts",
    scope: "createRuntimeTerminalCodec.import.write",
    rule: "private-iteration",
    expression: "chunks",
    reason: "Guest terminal iovecs, never private Stream provenance entries.",
  },
];

const payloadReturnScopes = new Set(["proc/abi.ts:ProcessABI.span", "proc/abi.ts:ProcessABI.view"]);
export const enforcedModules = [
  "browser/operations/cells.ts",
  "browser/operations/guest.ts",
  "browser/operations/writer.ts",
  "browser/display/protocol.ts",
  "browser/display/guest.ts",
  "browser/display/surface-info.ts",
  "browser/gpu/guest.ts",
  "browser/gpu/ring.ts",
  "browser/gpu/payload.ts",
  "browser/gpu/transport.ts",
  "browser/gpu/protocol.ts",
  "core/filesystem-section.ts",
  "proc/intrinsics.ts",
  "proc/intrinsics/core.ts",
  "proc/intrinsics/host.ts",
  "core/control/errors.ts",
  "proc/tty/table.ts",
  "proc/tty/endpoint.ts",
  "proc/tty/relayed.ts",
  "proc/tty/client.ts",
  "thread/guest-bootstrap.ts",
  "thread/guest-worker.ts",
  "thread/guest-imports.ts",
  "thread/entry.ts",
  "thread/lane.ts",
  "thread/protocol.ts",
  "browser/worker.ts",
  "browser/worker/contracts.ts",
  "browser/worker/completion.ts",
  "browser/worker/job-stop.ts",
  "browser/worker/process-bindings.ts",
  "browser/worker/preview1.ts",
  "browser/worker/memory.ts",
  "browser/worker/fork-controller.ts",
  "browser/worker/standalone-proc-imports.ts",
  "browser/worker/stdio.ts",
  "browser/preview1-socket.ts",
  "browser/guarded-stream.ts",
  "browser/runtime-terminals.ts",
  "browser/terminal-output.ts",
  "core/descriptors.ts",
  "group/member.ts",
  "group/protocol.ts",
  "link/dylink.ts",
  "proc/abi.ts",
  "proc/abi/poll.ts",
  "proc/abi/signal-dispatcher.ts",
  "proc/abi/signal-handlers.ts",
  "proc/abi/timers.ts",
  "proc/abi/tty.ts",
  "proc/abi/waitid.ts",
  "proc/owner/spawn-action-parse.ts",
  "proc/supervisor/access.ts",
  "proc/admission.ts",
  "core/control/cells.ts",
  "core/control/park-lane.ts",
  "core/control/signal-restart.ts",
  "proc/control.ts",
  "proc/directory.ts",
  "proc/directory/admission.ts",
  "proc/directory/state.ts",
  "proc/directory/arbiter.ts",
  "proc/filesystem-codec.ts",
  "proc/identity.ts",
  "proc/outcome.ts",
  "proc/observation.ts",
  "proc/pipes.ts",
  "proc/pipe/control.ts",
  "proc/pipe/cursor-word.ts",
  "proc/pipe/registry.ts",
  "proc/pipe/ring.ts",
  "proc/signals.ts",
  "proc/exec.ts",
  "proc/start-errno.ts",
  "proc/start-diagnostic.ts",
  "proc/start-failure.ts",
  "proc/types.ts",
  "proc/exec-access.ts",
  "proc/worker-client.ts",
  "proc/owner/lane.ts",
  "proc/client-fork.ts",
  "proc/owner/client-lane.ts",
  "proc/owner/request-codec.ts",
  "proc/owner/timer-codec.ts",
  "proc/owner/thread-codec.ts",
  "proc/owner/wire-io.ts",
  "proc/owner/worker-transport.ts",
  "proc/owner/attachment.ts",
  "proc/owner/directory-siblings.ts",
  "proc/owner/message-types.ts",
  "proc/owner/proc-operation.ts",
  "proc/owner/resource-kind.ts",
  "proc/owner/exact-bindings.ts",
  "proc/command-transfer.ts",
  "proc/worker-pipes.ts",
];

const transportOnlyModules = new Set(["core/memory-views.ts"]);

const roots = [
  "thread/guest-bootstrap.ts",
  "browser/preview1-worker.ts",
  "browser/worker.ts",
  "proc/worker-client.ts",
  "proc/worker-pipes.ts",
];
const views = new Set([
  "Int8Array",
  "Uint8Array",
  "Uint8ClampedArray",
  "Int16Array",
  "Uint16Array",
  "Int32Array",
  "Uint32Array",
  "Float32Array",
  "Float64Array",
  "BigInt64Array",
  "BigUint64Array",
  "DataView",
]);
const containers = new Set([
  "Array",
  "ReadonlyArray",
  "Map",
  "ReadonlyMap",
  "Set",
  "ReadonlySet",
  "WeakMap",
  "WeakSet",
]);
const authority = new Set([
  "GraphicsConnection",
  "GraphicsGrant",
  "GraphicsOpen",
  "GuestGpuConnection",
  "PayloadDirectory",
  "RecordRing",
  "RingWriter",
  "LogicalAppend",
  "LogicalReader",
  "RingTerminal",
  "Arena",
  "FilesystemTransportSection",
  "FilesystemRequestMemory",
  "FilesystemRequestBuffer",
  "FilesystemRequestPool",
  "FilesystemRequestAllocator",
  "SharedArrayBuffer",
  "TaggedCells",
  "OutcomeCell",
  "ProcessObserver",
  "ProcessObservationTransfer",
  "ControlCells",
  "OutcomeWord",
  "Descriptor",
  "DescriptorTable",
  "Resource",
  "Stream",
  "OpenDescription",
  "OpenFileDescription",
  "WorkerProcessTransport",
  "WorkerProcessClient",
  "WorkerProcessMessage",
  "WorkerDescriptorCodec",
  "PipeEndpoint",
  "PipeController",
  "PipeState",
  "PipePublicationRegistry",
  "PipeSpace",
  "PagePool",
  "PageMap",
  "Ring",
  "PipeEndpointHandle",
  "PipePublicationRegistryHandle",
  "FilesystemConnection",
  "FilesystemIdentity",
  "FilesystemReservation",
  "FilesystemCompletion",
  "FilesystemClient",
  "GuestOperationBinding",
  "OperationBinding",
  "OperationCells",
  "OperationWriter",
  "FilesystemSection",
  "SharedFilesystemState",
]);
const nativeOwners = new Set([
  "ObjectConstructor",
  "Reflect",
  "Atomics",
  "ArrayConstructor",
  "ArrayBufferConstructor",
  "SharedArrayBufferConstructor",
  "ProxyConstructor",
  "Function",
  "CallableFunction",
  "NewableFunction",
]);
const getters = new Set([
  "buffer",
  "byteLength",
  "byteOffset",
  "length",
  "size",
  "maxByteLength",
  "growable",
]);
const mutableMethods = new Set([
  "at",
  "copyWithin",
  "entries",
  "every",
  "fill",
  "filter",
  "find",
  "findIndex",
  "findLast",
  "findLastIndex",
  "forEach",
  "includes",
  "indexOf",
  "join",
  "keys",
  "lastIndexOf",
  "map",
  "reduce",
  "reduceRight",
  "reverse",
  "set",
  "slice",
  "some",
  "sort",
  "subarray",
  "toLocaleString",
  "toReversed",
  "toSorted",
  "toString",
  "values",
  "with",
  "get",
  "has",
  "add",
  "delete",
  "clear",
  "push",
  "pop",
  "shift",
  "unshift",
  "splice",
  "concat",
  "flat",
  "flatMap",
  "getInt8",
  "getInt16",
  "getInt32",
  "getUint8",
  "getUint16",
  "getUint32",
  "getBigInt64",
  "getBigUint64",
  "getFloat32",
  "getFloat64",
  "setInt8",
  "setInt16",
  "setInt32",
  "setUint8",
  "setUint16",
  "setUint32",
  "setBigInt64",
  "setBigUint64",
  "setFloat32",
  "setFloat64",
  "grow",
]);

function scopeOf(node: ast.Node): string {
  const names: string[] = [];
  for (let parent: ast.Node | undefined = node; parent; parent = parent.parent) {
    if (
      ast.isFunctionDeclaration(parent) ||
      ast.isMethodDeclaration(parent) ||
      ast.isClassDeclaration(parent) ||
      ast.isGetAccessorDeclaration(parent) ||
      ast.isSetAccessorDeclaration(parent)
    ) {
      if (parent.name) names.unshift(parent.name.getText());
    } else if (
      ast.isVariableDeclaration(parent) &&
      parent.initializer &&
      (ast.isArrowFunction(parent.initializer) || ast.isFunctionExpression(parent.initializer))
    ) {
      names.unshift(parent.name.getText());
    }
  }
  return names.join(".") || "<module>";
}

function runtimeImport(node: ast.Node): string | undefined {
  if (ast.isImportDeclaration(node)) {
    const clause = node.importClause;
    if (clause?.isTypeOnly) return;
    const bindings = clause?.namedBindings;
    if (
      !clause?.name &&
      bindings &&
      ast.isNamedImports(bindings) &&
      bindings.elements.length &&
      bindings.elements.every((binding) => binding.isTypeOnly)
    )
      return;
    if (ast.isStringLiteral(node.moduleSpecifier)) return node.moduleSpecifier.text;
  }
  if (ast.isExportDeclaration(node)) {
    if (node.isTypeOnly) return;
    const clause = node.exportClause;
    if (
      clause &&
      ast.isNamedExports(clause) &&
      clause.elements.length &&
      clause.elements.every((binding) => binding.isTypeOnly)
    )
      return;
    if (node.moduleSpecifier && ast.isStringLiteral(node.moduleSpecifier))
      return node.moduleSpecifier.text;
  }
  if (!ast.isCallExpression(node) || node.expression.kind !== ast.SyntaxKind.ImportKeyword) return;
  const path = node.arguments[0];
  if (path && (ast.isStringLiteral(path) || ast.isNoSubstitutionTemplateLiteral(path)))
    return path.text;
}

function runtimeImports(file: ast.SourceFile): string[] {
  const imports: string[] = [];
  function visit(node: ast.Node): void {
    const specifier = runtimeImport(node);
    if (specifier !== undefined) imports.push(specifier);
    node.forEachChild(visit);
  }
  visit(file);
  return imports;
}

/** Provenance flows through initializers, callback captures, and container elements. */
interface InferenceContext {
  program: ast.Program;
  checker: ast.TypeChecker;
  memo: Map<ast.Node, Set<string>>;
  root: string;
}

function mergeNames(target: Set<string>, source: Set<string>): void {
  for (const name of source) target.add(name);
}

function addElementNames(target: Set<string>, source: Set<string>): void {
  if (source.has("#private")) target.add("#private");
  for (const name of source) if (!name.startsWith("#")) target.add(`#element:${name}`);
}

function elementTypes(source: Set<string>): Set<string> {
  const result = new Set<string>();
  for (const name of source) if (name.startsWith("#element:")) result.add(name.slice(9));
  if (source.has("#private")) result.add("#private");
  return result;
}

function declarationAt(checker: ast.TypeChecker, node: ast.Node): ast.Declaration | undefined {
  const symbol =
    ast.isIdentifier(node) && ast.isShorthandPropertyAssignment(node.parent)
      ? checker.getShorthandAssignmentValueSymbol(node.parent)
      : checker.getSymbolAtLocation(node);
  return symbol?.valueDeclaration ?? symbol?.declarations?.[0];
}

function memberDeclaration(
  context: InferenceContext,
  access: ast.Node,
  receiver: ast.Expression,
  name: string,
): ast.Declaration | undefined {
  if (ast.isPropertyAccessExpression(access) && ast.isPrivateIdentifier(access.name))
    return declarationAt(context.checker, access.name);
  const property = context.checker.getTypeAtLocation(receiver).getProperty(name);
  return property?.valueDeclaration ?? property?.declarations?.[0];
}

function interfaceTypeNames(
  context: InferenceContext,
  declared: ast.InterfaceDeclaration,
  result: Set<string>,
  seen: Set<ast.Node>,
): void {
  for (const heritage of declared.heritageClauses ?? []) {
    for (const expr of heritage.types) {
      mergeNames(result, typeNames(context, expr.expression, seen));
    }
  }
  for (const memberNode of declared.members) {
    if (!ast.isPropertySignature(memberNode)) continue;
    if (typeNames(context, memberNode.type, new Set(seen)).has("#private")) {
      result.add("#private");
    }
  }
}

function resolveDeclaredTypeNames(
  context: InferenceContext,
  node: ast.Identifier,
  result: Set<string>,
  seen: Set<ast.Node>,
): void {
  const symbol = context.checker.getSymbolAtLocation(node);
  const resolved =
    symbol && symbol.flags & ast.SymbolFlags.Alias
      ? context.checker.getAliasedSymbol(symbol)
      : symbol;
  const declared = resolved?.declarations?.find(
    (declaration) =>
      ast.isTypeAliasDeclaration(declaration) || ast.isInterfaceDeclaration(declaration),
  );
  if (
    !declared ||
    context.program.isSourceFileDefaultLibrary(declared.getSourceFile()) ||
    seen.has(declared)
  ) {
    return;
  }
  seen.add(declared);
  if (ast.isTypeAliasDeclaration(declared)) {
    mergeNames(result, typeNames(context, declared.type, seen));
    return;
  }
  interfaceTypeNames(context, declared, result, seen);
}

function typeNames(
  context: InferenceContext,
  node: ast.Node | undefined,
  seen: Set<ast.Node>,
): Set<string> {
  const result = new Set<string>();
  if (!node) return result;
  if (ast.isTypeReferenceNode(node)) {
    if (["WebAssembly.Imports", "WebAssembly.ModuleImports"].includes(node.typeName.getText()))
      result.add("#private");
    mergeNames(result, typeNames(context, node.typeName, seen));
    for (const argument of node.typeArguments ?? [])
      addElementNames(result, typeNames(context, argument, new Set(seen)));
    return result;
  }
  if (ast.isIdentifier(node)) {
    result.add(node.text);
    if (authority.has(node.text) || views.has(node.text)) result.add("#private");
    resolveDeclaredTypeNames(context, node, result, seen);
    return result;
  }
  if (ast.isArrayTypeNode(node) || ast.isTupleTypeNode(node)) {
    result.add("Array");
    node.forEachChild((child) => addElementNames(result, typeNames(context, child, new Set(seen))));
    return result;
  }
  if (ast.isFunctionTypeNode(node)) {
    result.add("Function");
    result.add("#private");
    return result;
  }
  if (ast.isTypeLiteralNode(node)) {
    node.forEachChild((child) => {
      if (typeNames(context, child, new Set(seen)).has("#private")) result.add("#private");
    });
    return result;
  }
  node.forEachChild((child) => mergeNames(result, typeNames(context, child, seen)));
  return result;
}

function inferVariable(
  context: InferenceContext,
  node:
    | ast.VariableDeclaration
    | ast.ParameterDeclaration
    | ast.PropertyDeclaration
    | ast.PropertySignature,
  seen: Set<ast.Node>,
): Set<string> {
  if (node.type) return typeNames(context, node.type, new Set());
  if ("initializer" in node && node.initializer) return inferNode(context, node.initializer, seen);
  if (
    ast.isVariableDeclaration(node) &&
    ast.isVariableDeclarationList(node.parent) &&
    ast.isForOfStatement(node.parent.parent)
  )
    return elementTypes(inferNode(context, node.parent.parent.expression, seen));
  return new Set();
}

function inferImport(context: InferenceContext, node: ast.ImportSpecifier): Set<string> {
  const result = new Set([(node.propertyName ?? node.name).text]);
  const declaration = node.parent.parent.parent;
  if (!ast.isImportDeclaration(declaration)) return result;
  const specifier = declaration.moduleSpecifier.getText().slice(1, -1);
  const path = relative(
    context.root,
    resolve(dirname(node.getSourceFile().fileName), specifier).replace(/\.js$/, ".ts"),
  );
  if (specifier.startsWith(".") && Object.hasOwn(intrinsicModules, path)) result.add("#captured");
  return result;
}

function inferNew(
  context: InferenceContext,
  node: ast.NewExpression,
  seen: Set<ast.Node>,
): Set<string> {
  const result = new Set<string>();
  const candidates = inferNode(context, node.expression, new Set(seen));
  const constructor = Array.from(candidates).find(
    (name) =>
      views.has(name.replace(/Constructor$/, "")) ||
      containers.has(name.replace(/Constructor$/, "")) ||
      name === "SharedArrayBufferConstructor",
  );
  const name = (constructor ?? node.expression.getText()).replace(/Constructor$/, "");
  result.add(name);
  if (views.has(name) || authority.has(name)) result.add("#private");
  for (const type of node.typeArguments ?? [])
    addElementNames(result, typeNames(context, type, new Set()));
  for (const argument of node.arguments ?? []) {
    if (inferNode(context, argument, new Set(seen)).has("#private")) result.add("#private");
  }
  return result;
}

function inferArrayLiteral(
  context: InferenceContext,
  node: ast.ArrayLiteralExpression,
  seen: Set<ast.Node>,
): Set<string> {
  const result = new Set(["Array"]);
  for (const element of node.elements)
    addElementNames(result, inferNode(context, element, new Set(seen)));
  return result;
}

function inferObjectLiteral(
  context: InferenceContext,
  node: ast.ObjectLiteralExpression,
  seen: Set<ast.Node>,
): Set<string> {
  const result = new Set<string>();
  for (const property of node.properties) {
    if (ast.isPropertyAssignment(property))
      mergeNames(result, inferNode(context, property.initializer, new Set(seen)));
    if (ast.isShorthandPropertyAssignment(property))
      mergeNames(result, inferNode(context, property.name, new Set(seen)));
  }
  return result;
}

type CapturingFunction = ast.ArrowFunction | ast.FunctionExpression | ast.FunctionDeclaration;

function inferFunctionCaptures(
  context: InferenceContext,
  node: CapturingFunction,
  seen: Set<ast.Node>,
): Set<string> {
  const result = new Set(["Function"]);
  if (!node.body) return result;
  function visit(child: ast.Node): void {
    if (ast.isTypeNode(child)) return;
    if (capturesPrivateValue(context, child, node, seen)) result.add("#private");
    child.forEachChild(visit);
  }
  for (const parameter of node.parameters) visit(parameter);
  visit(node.body);
  return result;
}

function capturesPrivateValue(
  context: InferenceContext,
  child: ast.Node,
  owner: CapturingFunction,
  seen: Set<ast.Node>,
): boolean {
  if (!ast.isIdentifier(child) && child.kind !== ast.SyntaxKind.ThisKeyword) return false;
  const parent = child.parent;
  if (
    ast.isIdentifier(child) &&
    "name" in parent &&
    parent.name === child &&
    !ast.isShorthandPropertyAssignment(parent)
  )
    return false;
  const declaration = ast.isIdentifier(child) ? declarationAt(context.checker, child) : undefined;
  for (let ancestor: ast.Node | undefined = declaration; ancestor; ancestor = ancestor.parent) {
    if (ancestor === owner) return false;
  }
  return inferNode(context, child, new Set(seen)).has("#private");
}

function inferFunction(
  context: InferenceContext,
  node: ast.FunctionDeclaration | ast.MethodDeclaration | ast.GetAccessorDeclaration,
  seen: Set<ast.Node>,
): Set<string> {
  const result = typeNames(context, node.type, new Set());
  if (node.type || !node.body) return result;
  function visit(child: ast.Node): void {
    if (ast.isReturnStatement(child))
      mergeNames(result, inferNode(context, child.expression, new Set(seen)));
    if (!ast.isFunctionLike(child)) child.forEachChild(visit);
  }
  node.body.forEachChild(visit);
  return result;
}

function inferCall(
  context: InferenceContext,
  node: ast.CallExpression,
  seen: Set<ast.Node>,
): Set<string> {
  const result = new Set<string>();
  const access = member(node.expression);
  if (access) {
    const receiver = inferNode(context, access.receiver, new Set(seen));
    const method = memberDeclaration(context, node.expression, access.receiver, access.name);
    if (method) mergeNames(result, inferNode(context, method, new Set(seen)));
    if (["slice", "subarray", "filter", "map", "concat", "splice"].includes(access.name))
      mergeNames(result, receiver);
    if (["get", "values", "entries", "keys"].includes(access.name))
      mergeNames(result, elementTypes(receiver));
    return result;
  }
  if (!ast.isIdentifier(node.expression)) return result;
  const declared = declarationAt(context.checker, node.expression);
  if (declared) mergeNames(result, inferNode(context, declared, seen));
  const names = new Set(result);
  mergeNames(names, inferNode(context, node.expression, new Set(seen)));
  if (names.has("typedArraySubarray") || names.has("arrayFrom"))
    mergeNames(result, inferNode(context, node.arguments[0], seen));
  if (names.has("objectEntries") || names.has("objectValues")) {
    result.add("Array");
    addElementNames(result, inferNode(context, node.arguments[0], seen));
  }
  if (names.has("mapGet"))
    mergeNames(result, elementTypes(inferNode(context, node.arguments[0], seen)));
  if (names.has("typedArrayBuffer")) {
    result.add("SharedArrayBuffer");
    result.add("#private");
  }
  return result;
}

function inferMember(context: InferenceContext, node: ast.Node, seen: Set<ast.Node>): Set<string> {
  const result = new Set<string>();
  const access = member(node);
  if (!access)
    return ast.isElementAccessExpression(node)
      ? elementTypes(inferNode(context, node.expression, new Set(seen)))
      : result;
  const receiver = inferNode(context, access.receiver, new Set(seen));
  const property = memberDeclaration(context, node, access.receiver, access.name);
  if (property) inferMemberProperty(context, result, receiver, property, seen);
  applySpecialMemberRules(result, receiver, access.name, node);
  return result;
}

function inferMemberProperty(
  context: InferenceContext,
  result: Set<string>,
  receiver: Set<string>,
  property: ast.Node,
  seen: Set<ast.Node>,
): void {
  if (ast.isMethodSignature(property) || ast.isMethodDeclaration(property)) {
    result.add("Function");
    if (receiver.has("#private")) result.add("#private");
    return;
  }
  mergeNames(result, inferNode(context, property, new Set(seen)));
}

function applySpecialMemberRules(
  result: Set<string>,
  receiver: Set<string>,
  name: string,
  node: ast.Node,
): void {
  if (name === "buffer" && Array.from(receiver).some((entry) => views.has(entry))) {
    result.add("SharedArrayBuffer");
    result.add("#private");
  }
  if (
    name === "prototype" &&
    Array.from(receiver).some(
      (entry) => views.has(entry) || containers.has(entry) || entry === "Function",
    )
  ) {
    mergeNames(result, receiver);
    result.delete("#private");
    result.add("#prototype");
  } else if (
    mutableMethods.has(name) &&
    Array.from(receiver).some((entry) => views.has(entry) || containers.has(entry))
  ) {
    result.add("Function");
    if (receiver.has("#private")) result.add("#private");
  }
  if (
    Array.from(receiver).some((entry) => ["Object", "Reflect", "Atomics", "Array"].includes(entry))
  ) {
    result.add("#builtin");
    result.add("Function");
  }
  if (ast.isElementAccessExpression(node) && !ast.isStringLiteral(node.argumentExpression))
    mergeNames(result, elementTypes(receiver));
}

function inferComposite(
  context: InferenceContext,
  node: ast.Node,
  seen: Set<ast.Node>,
): Set<string> {
  if (ast.isAsExpression(node) || ast.isTypeAssertionExpression(node)) {
    const result = typeNames(context, node.type, new Set());
    mergeNames(result, inferNode(context, node.expression, seen));
    return result;
  }
  if (
    ast.isParenthesizedExpression(node) ||
    ast.isNonNullExpression(node) ||
    ast.isAwaitExpression(node) ||
    ast.isSpreadElement(node)
  )
    return inferNode(context, node.expression, seen);
  if (ast.isConditionalExpression(node)) {
    const result = inferNode(context, node.whenTrue, new Set(seen));
    mergeNames(result, inferNode(context, node.whenFalse, new Set(seen)));
    return result;
  }
  if (ast.isBinaryExpression(node)) {
    const result = inferNode(context, node.left, new Set(seen));
    mergeNames(result, inferNode(context, node.right, new Set(seen)));
    return result;
  }
  if (ast.isArrowFunction(node) || ast.isFunctionExpression(node))
    return inferFunctionCaptures(context, node, seen);
  if (
    ast.isFunctionDeclaration(node) ||
    ast.isMethodDeclaration(node) ||
    ast.isGetAccessorDeclaration(node)
  )
    return inferFunction(context, node, seen);
  if (ast.isCallExpression(node)) return inferCall(context, node, seen);
  return inferMember(context, node, seen);
}

function inferNode(
  context: InferenceContext,
  node: ast.Node | undefined,
  seen = new Set<ast.Node>(),
): Set<string> {
  if (!node || seen.has(node)) return new Set();
  const known = context.memo.get(node);
  if (known) return known;
  seen.add(node);
  let result: Set<string>;
  if (
    ast.isVariableDeclaration(node) ||
    ast.isParameter(node) ||
    ast.isPropertyDeclaration(node) ||
    ast.isPropertySignature(node)
  )
    result = inferVariable(context, node, seen);
  else if (ast.isImportSpecifier(node)) result = inferImport(context, node);
  else if (ast.isIdentifier(node)) {
    const declared = declarationAt(context.checker, node);
    if (!declared || context.program.isSourceFileDefaultLibrary(declared.getSourceFile()))
      result = new Set([node.text]);
    else if (ast.isFunctionDeclaration(declared))
      result = inferFunctionCaptures(context, declared, seen);
    else result = inferNode(context, declared, seen);
  } else if (node.kind === ast.SyntaxKind.ThisKeyword) {
    const name = context.checker.getTypeAtLocation(node).getSymbol()?.getName();
    result = name ? new Set([name]) : new Set();
  } else if (ast.isNewExpression(node)) result = inferNew(context, node, seen);
  else if (ast.isArrayLiteralExpression(node)) result = inferArrayLiteral(context, node, seen);
  else if (ast.isObjectLiteralExpression(node)) result = inferObjectLiteral(context, node, seen);
  else result = inferComposite(context, node, seen);
  return finalizeInference(context, node, result);
}

function finalizeInference(
  context: InferenceContext,
  node: ast.Node,
  result: Set<string>,
): Set<string> {
  const key = `${relative(context.root, node.getSourceFile().fileName)}:${scopeOf(node)}`;
  if (
    (ast.isMethodDeclaration(node) || ast.isFunctionDeclaration(node)) &&
    payloadReturnScopes.has(key)
  ) {
    result.delete("#private");
    result.add("#payload");
  }
  if (
    !result.has("#payload") &&
    Array.from(result).some((name) => authority.has(name) || views.has(name))
  )
    result.add("#private");
  context.memo.set(node, result);
  return result;
}

function inference(program: ast.Program, root: string) {
  const checker = program.getTypeChecker();
  const context: InferenceContext = { program, checker, root, memo: new Map() };
  return {
    isLiveTransportCall: createTransportCheck(program, checker, root),
    infer: (node: ast.Node | undefined, seen?: Set<ast.Node>) => inferNode(context, node, seen),
    declaration: (node: ast.Node) => declarationAt(checker, node),
    isPrivate: (node: ast.Node) => inferNode(context, node).has("#private"),
  };
}

function loadReachableFiles(program: ast.Program, root: string): Map<string, ast.SourceFile> {
  const files = new Map<string, ast.SourceFile>();
  const pending = Array.from(roots, (file) => resolve(root, file));
  while (pending.length) {
    const path = pending.pop()!;
    if (isSkippedAuthorityPath(files, root, path)) continue;
    const file = program.getSourceFile(path);
    if (!file) throw new Error(`private-authority checker cannot inspect ${path}`);
    files.set(path, file);
    pending.push(...resolveRuntimeDependencies(path, file));
  }
  return files;
}

function isSkippedAuthorityPath(
  files: ReadonlyMap<string, ast.SourceFile>,
  root: string,
  path: string,
): boolean {
  return (
    files.has(path) ||
    Boolean(
      trustedModules[relative(root, path)] &&
      !Object.hasOwn(intrinsicModules, relative(root, path)),
    )
  );
}

function resolveRuntimeDependencies(path: string, file: ast.SourceFile): string[] {
  const dependencies: string[] = [];
  for (const specifier of runtimeImports(file)) {
    if (!specifier.startsWith(".")) continue;
    const original = resolve(dirname(path), specifier);
    let dependency = original.replace(/\.js$/, ".ts");
    if (!existsSync(dependency))
      dependency = existsSync(original) ? original : resolve(dependency, "index.ts");
    dependencies.push(dependency);
  }
  return dependencies;
}

function assertProcModulesClassified(root: string): void {
  for (const name of readdirSync(resolve(root, "proc"), { encoding: "utf8", recursive: true })) {
    const path = `proc/${name}`;
    if (!name.endsWith(".ts") || name === "index.ts") continue;
    if (enforcedModules.includes(path) || trustedModules[path]) continue;
    throw new Error(`classify new authority module ${path}`);
  }
}

function collectAuthorityFindings(
  files: ReadonlyMap<string, ast.SourceFile>,
  analysis: ReturnType<typeof inference>,
  root: string,
  extraFiles: readonly string[],
  auditDependencies: boolean,
): AuthorityFinding[] {
  const findings: AuthorityFinding[] = [];
  for (const file of files.values()) {
    const path = relative(root, file.fileName);
    const enforceAllRules =
      !transportOnlyModules.has(path) &&
      (auditDependencies || enforcedModules.includes(path) || extraFiles.includes(path));
    findings.push(...scanSource(analysis, file, path, enforceAllRules));
  }
  return findings;
}

export async function scanAuthorityProject(
  root: string,
  extraFiles: readonly string[] = [],
  auditDependencies = false,
  readFile?: (path: string) => string | undefined,
): Promise<AuthorityFinding[]> {
  const program = createAuthorityProgram(root, roots.concat(extraFiles), readFile);
  const files = loadReachableFiles(program, root);
  for (const extra of extraFiles) {
    const path = resolve(root, extra);
    const file = program.getSourceFile(path);
    if (!file) throw new Error(`private-authority checker cannot inspect fixture ${path}`);
    files.set(path, file);
  }
  assertProcModulesClassified(root);
  const analysis = inference(program, root);
  return collectAuthorityFindings(files, analysis, root, extraFiles, auditDependencies);
}

function initializer(
  analysis: ReturnType<typeof inference>,
  node: ast.Node,
  seen = new Set<ast.Node>(),
): ast.Node {
  node = unwrap(node);
  if (seen.has(node)) return node;
  seen.add(node);
  if (!ast.isIdentifier(node)) return node;
  const declaration = analysis.declaration(node);
  if (declaration && ast.isVariableDeclaration(declaration) && declaration.initializer)
    return initializer(analysis, declaration.initializer, seen);
  return node;
}
function nativeName(
  analysis: ReturnType<typeof inference>,
  node: ast.Node,
  seen = new Set<ast.Node>(),
): string {
  node = unwrap(node);
  if (seen.has(node)) return "";
  seen.add(node);
  const access = member(node);
  if (access && ["Object", "Reflect"].includes(access.receiver.getText()))
    return `${access.receiver.getText()}.${access.name}`;
  if (!ast.isIdentifier(node)) return "";
  const declaration = analysis.declaration(node);
  if (declaration && ast.isVariableDeclaration(declaration) && declaration.initializer)
    return nativeName(analysis, declaration.initializer, seen);
  const name =
    declaration && ast.isImportSpecifier(declaration)
      ? (declaration.propertyName ?? declaration.name).text
      : node.text;
  return (
    (
      {
        objectCreate: "Object.create",
        objectDefineProperty: "Object.defineProperty",
        reflectDefineProperty: "Reflect.defineProperty",
        ProxyConstructor: "Proxy",
        SharedArrayBufferConstructor: "SharedArrayBuffer",
        ArrayBufferConstructor: "ArrayBuffer",
        arrayFrom: "Array.from",
      } as Record<string, string>
    )[name] ?? name
  );
}

function checkPropertyMap(
  analysis: ReturnType<typeof inference>,
  argument: ast.Node | undefined,
  check: (node: ast.Node | undefined) => void,
): void {
  check(argument);
  if (!argument) return;
  const map = initializer(analysis, argument);
  if (!ast.isObjectLiteralExpression(map)) return;
  for (const property of map.properties) {
    if (ast.isPropertyAssignment(property)) check(property.initializer);
  }
}

/** Native conversion can consult inherited hooks even through captured methods.
 * Check the capture module too: its call arguments are not a trusted boundary. */
function checkNativeConversions(
  analysis: ReturnType<typeof inference>,
  node: ast.Node,
  check: (node: ast.Node | undefined) => void,
): void {
  if (!ast.isCallExpression(node) && !ast.isNewExpression(node)) return;
  const name = nativeName(analysis, node.expression),
    args = node.arguments ?? [];
  if (["Object.defineProperty", "Reflect.defineProperty"].includes(name)) check(args[2]);
  if (["Object.create", "Object.defineProperties"].includes(name))
    checkPropertyMap(analysis, args[1], check);
  if (["Proxy", "SharedArrayBuffer", "ArrayBuffer"].includes(name)) check(args[1]);
  if (name === "Array.from") check(args[0]);
}

interface ScanContext {
  enforceAllRules: boolean;
  analysis: ReturnType<typeof inference>;
  path: string;
  report: (node: ast.Node, rule: AuthorityFinding["rule"]) => void;
}

function isPositiveWrapperTest(test: ast.Node, receiverText: string): boolean {
  return (
    ast.isCallExpression(test) &&
    test.expression.getText() === "isInstance" &&
    test.arguments[0]?.getText() === receiverText &&
    ["TaggedCells", "OutcomeCell"].includes(test.arguments[1]?.getText() ?? "")
  );
}

function isWrapperBranch(node: ast.Node, receiver: ast.Node): boolean {
  const receiverText = receiver.getText();
  let child = node;
  for (let parent = child.parent; parent; child = parent, parent = parent.parent) {
    if (
      ast.isConditionalExpression(parent) &&
      parent.whenTrue === child &&
      isPositiveWrapperTest(parent.condition, receiverText)
    )
      return true;
    if (
      ast.isIfStatement(parent) &&
      parent.thenStatement === child &&
      isPositiveWrapperTest(parent.expression, receiverText)
    )
      return true;
  }
  return false;
}

function isMutableGetterAccess(
  analysis: ReturnType<typeof inference>,
  node: ast.Node,
  access: { receiver: ast.Expression; name: string },
): boolean {
  if (!analysis.isPrivate(access.receiver) || isWrapperBranch(node, access.receiver)) return false;
  if (
    access.name === "constructor" ||
    access.name === "Symbol.species" ||
    access.name === "Symbol.iterator"
  )
    return false;
  if (!getters.has(access.name)) return false;
  const names = analysis.infer(access.receiver);
  return (
    Array.from(names).some((name) => views.has(name)) ||
    (["byteLength", "maxByteLength", "growable"].includes(access.name) &&
      names.has("SharedArrayBuffer")) ||
    (access.name === "size" && Array.from(names).some((name) => containers.has(name)))
  );
}

function scanAccess(
  node: ast.Node,
  access: { receiver: ast.Expression; name: string },
  context: ScanContext,
): void {
  if (!context.analysis.isPrivate(access.receiver)) return;
  if (
    access.name === "constructor" ||
    access.name === "Symbol.species" ||
    access.name === "Symbol.iterator"
  ) {
    context.report(node, "species");
    return;
  }
  if (isMutableGetterAccess(context.analysis, node, access)) context.report(node, "mutable-getter");
}

function hasPrivateArgument(
  node: ast.CallExpression | ast.NewExpression,
  analysis: ReturnType<typeof inference>,
): boolean {
  return Array.from(node.arguments ?? []).some((argument) => analysis.isPrivate(argument));
}

function isAuthorityGlobal(node: ast.CallExpression | ast.NewExpression): boolean {
  return (
    node.expression.getText() === "Date" ||
    /^(?:globalThis\.)?(?:crypto\.(?:randomUUID|getRandomValues)|performance\.now|Date\.now|setTimeout|clearTimeout|queueMicrotask|structuredClone)$/.test(
      node.expression.getText(),
    )
  );
}

function isMutableBuiltinCall(
  node: ast.CallExpression | ast.NewExpression,
  callee: { receiver: ast.Expression; name: string } | undefined,
  analysis: ReturnType<typeof inference>,
): boolean {
  const privateArgument = hasPrivateArgument(node, analysis);
  if (!callee) {
    if (ast.isCallExpression(node))
      return analysis.infer(node.expression).has("#builtin") && privateArgument;
    const names = analysis.infer(node.expression);
    return (
      !names.has("#captured") &&
      Array.from(names).some(
        (name) =>
          views.has(name) ||
          name === "SharedArrayBuffer" ||
          name === "Proxy" ||
          containers.has(name),
      ) &&
      (privateArgument || analysis.isPrivate(node))
    );
  }
  const receiverNames = analysis.infer(callee.receiver);
  const nativeReceiver = Array.from(receiverNames).some(
    (name) => views.has(name) || containers.has(name) || name === "SharedArrayBuffer",
  );
  const nativeMutation =
    nativeReceiver &&
    !isWrapperBranch(node, callee.receiver) &&
    mutableMethods.has(callee.name) &&
    (analysis.isPrivate(callee.receiver) || privateArgument);
  const nativeOwner =
    Array.from(receiverNames).some(
      (name) =>
        nativeOwners.has(name) || ["Object", "Reflect", "Atomics", "Array", "Proxy"].includes(name),
    ) && privateArgument;
  const functionCall =
    ["call", "apply", "bind"].includes(callee.name) &&
    receiverNames.has("Function") &&
    (analysis.isPrivate(callee.receiver) || privateArgument);
  return nativeMutation || nativeOwner || functionCall;
}

function scanCall(node: ast.CallExpression | ast.NewExpression, context: ScanContext): void {
  const target = unwrap(node.expression);
  const callee = member(target);
  if (
    context.analysis.isLiveTransportCall(node) ||
    (context.enforceAllRules && isAuthorityGlobal(node))
  )
    context.report(node, "authority-global");
  if (context.enforceAllRules && isMutableBuiltinCall(node, callee, context.analysis))
    context.report(node, "mutable-builtin");
}

function arrayBindingSource(pattern: ast.ArrayBindingPattern): ast.Node | undefined {
  for (let owner: ast.Node | undefined = pattern.parent; owner; owner = owner.parent) {
    if (ast.isVariableDeclaration(owner)) return owner.initializer ?? owner;
    if (ast.isParameter(owner)) return owner;
    if (
      !ast.isBindingElement(owner) &&
      !ast.isArrayBindingPattern(owner) &&
      !ast.isObjectBindingPattern(owner)
    )
      return;
  }
  return undefined;
}

function scanNode(node: ast.Node, context: ScanContext): void {
  if (context.enforceAllRules)
    checkNativeConversions(context.analysis, node, (argument) => {
      const literal = argument && initializer(context.analysis, argument);
      if (!literal || !ast.isObjectLiteralExpression(literal)) return;
      const hasNullPrototype = literal.properties.some(
        (property) =>
          ast.isPropertyAssignment(property) &&
          property.name.getText() === "__proto__" &&
          property.initializer.kind === ast.SyntaxKind.NullKeyword,
      );
      if (!hasNullPrototype) context.report(literal, "native-conversion");
    });
  if (Object.hasOwn(intrinsicModules, context.path)) return;
  if (context.path === "proc/worker-pipes.ts" && scopeOf(node).split(".")[0] === "WorkerPipeBroker")
    return;
  if (ast.isCallExpression(node) || ast.isNewExpression(node)) scanCall(node, context);
  if (!context.enforceAllRules) return;
  if (ast.isArrayBindingPattern(node)) {
    const source = arrayBindingSource(node);
    if (source && context.analysis.isPrivate(source)) context.report(node, "private-iteration");
    return;
  }
  if (ast.isForOfStatement(node) || ast.isSpreadElement(node)) {
    if (context.analysis.isPrivate(node.expression))
      context.report(node.expression, "private-iteration");
    return;
  }
  const access = member(node);
  if (access) scanAccess(node, access, context);
}

function scanSource(
  analysis: ReturnType<typeof inference>,
  file: ast.SourceFile,
  path: string,
  enforceAllRules: boolean,
): AuthorityFinding[] {
  const nodes: ast.Node[] = [];
  function visit(node: ast.Node): void {
    if (
      ast.isCallExpression(node) ||
      ast.isNewExpression(node) ||
      (enforceAllRules &&
        (member(node) ||
          ast.isForOfStatement(node) ||
          ast.isArrayBindingPattern(node) ||
          ast.isSpreadElement(node)))
    )
      nodes.push(node);
    node.forEachChild(visit);
  }
  visit(file);
  const findings: AuthorityFinding[] = [];
  const report = (node: ast.Node, rule: AuthorityFinding["rule"]): void => {
    const finding: AuthorityFinding = {
      file: path,
      line: file.text.slice(0, node.getStart()).split("\n").length,
      scope: scopeOf(node),
      rule,
      expression: node.getText(),
    };
    if (
      !payloadExceptions.some(
        (entry) =>
          entry.file === path &&
          entry.scope === finding.scope &&
          entry.rule === rule &&
          entry.expression === finding.expression,
      )
    )
      findings.push(finding);
  };
  const context: ScanContext = { analysis, path, report, enforceAllRules };
  for (const node of nodes) scanNode(node, context);
  return findings;
}

if (import.meta.main) {
  const root = resolve(import.meta.dir, "..");
  const findings = await scanAuthorityProject(root, [], Bun.argv.includes("--audit-dependencies"));
  for (const finding of findings)
    console.error(
      `${finding.file}:${finding.line} ${finding.rule} [${finding.scope}] ${finding.expression.replace(/\s+/g, " ").slice(0, 220)}`,
    );
  console.log(`${findings.length} private-authority boundary findings`);
  if (findings.length) process.exitCode = 1;
}
