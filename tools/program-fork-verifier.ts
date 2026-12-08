// Layer 3 fail-closed Wasm binary verifier for Waffle's opt-in C fork-to-exec profile.
import assert from "node:assert/strict";
import {
  forkProfileImports,
  parseForkModule,
  type DecodedFunction,
  type DecodedInstr,
  type FunctionSignature,
  type TryClauseKind,
  type TryTableClause,
} from "./program-fork-wasm.ts";

export type ForkProfileVerification = "required" | "none";

interface ModuleModel {
  readonly types: readonly FunctionSignature[];
  readonly funcTypes: readonly number[];
  readonly tagTypes: readonly number[];
  readonly functions: readonly DecodedFunction[];
  readonly forkBeginIndex: number;
  readonly mayThrow: ReadonlySet<number>;
}

function hasThrowingCallee(callees: ReadonlySet<number>, mayThrow: ReadonlySet<number>): boolean {
  for (const callee of callees) {
    if (mayThrow.has(callee)) return true;
  }
  return false;
}

function scanFunctionThrows(fn: DecodedFunction, mayThrow: Set<number>): Set<number> {
  const callees = new Set<number>();
  for (const instr of fn.instrs) {
    if (
      instr.kind === "throw" ||
      instr.kind === "throw_ref" ||
      instr.kind === "call_indirect" ||
      instr.kind === "return_call_indirect"
    ) {
      mayThrow.add(fn.funcIndex);
      continue;
    }
    if (instr.kind === "call" || instr.kind === "return_call") {
      callees.add(instr.index!);
    }
  }
  return callees;
}

function computeMayThrow(functions: readonly DecodedFunction[]): Set<number> {
  const mayThrow = new Set<number>();
  const directCalls = new Map<number, Set<number>>();
  for (const fn of functions) {
    directCalls.set(fn.funcIndex, scanFunctionThrows(fn, mayThrow));
  }
  let changed = true;
  while (changed) {
    changed = false;
    for (const [caller, callees] of directCalls) {
      if (mayThrow.has(caller) || !hasThrowingCallee(callees, mayThrow)) continue;
      mayThrow.add(caller);
      changed = true;
    }
  }
  return mayThrow;
}

interface ControlFrame {
  readonly kind: "func" | "block" | "loop" | "if" | "try_table";
  readonly startIdx: number;
  readonly paramCount: number;
  readonly resultCount: number;
  readonly branchArity: number;
  elseIdx?: number;
  endIdx: number;
  branchTarget: number;
}

interface ResolvedTryClause {
  readonly kind: TryClauseKind;
  readonly tag?: number;
  readonly targetFrame: ControlFrame;
  readonly pushedCount: number;
}

interface TryTableScope {
  readonly startIdx: number;
  readonly endIdx: number;
  readonly clauses: readonly ResolvedTryClause[];
}

interface ExceptionEdge {
  readonly from: number;
  readonly to: number;
  readonly targetFrame: ControlFrame;
  readonly pushedCount: number;
}

interface FunctionCfg {
  readonly normalSucc: readonly (readonly number[])[];
  readonly normalPreds: readonly (readonly number[])[];
  readonly allSucc: readonly (readonly number[])[];
  readonly allPreds: readonly (readonly number[])[];
  readonly excEdges: readonly ExceptionEdge[];
  readonly excEdgesFrom: readonly (readonly ExceptionEdge[])[];
  readonly blockFrames: ReadonlyMap<number, ControlFrame>;
  readonly elseFrames: ReadonlyMap<number, ControlFrame>;
  readonly endFrames: ReadonlyMap<number, ControlFrame>;
  readonly branchTargets: ReadonlyMap<number, readonly ControlFrame[]>;
}

function resolveControlLabel(
  path: string,
  fnName: string,
  stack: readonly ControlFrame[],
  depth: number,
): ControlFrame {
  const frame = stack[stack.length - 1 - depth];
  assert.ok(frame !== undefined, `${path}: invalid branch depth ${depth} in ${fnName}`);
  return frame;
}

function frameBranchTarget(frame: ControlFrame, endIdx: number): number {
  if (frame.kind === "loop") return frame.startIdx + 1;
  if (frame.kind === "func") return endIdx;
  return endIdx + 1;
}

function clausePushedCount(
  path: string,
  clause: TryTableClause,
  model: ModuleModel,
): number {
  if (clause.kind === "catch_all") return 0;
  if (clause.kind === "catch_all_ref") return 1;
  const tagTypeIdx = model.tagTypes[clause.tag!];
  assert.ok(tagTypeIdx !== undefined, `${path}: invalid exception tag index ${clause.tag}`);
  const sig = model.types[tagTypeIdx];
  assert.ok(sig !== undefined, `${path}: invalid tag type index ${tagTypeIdx}`);
  return sig.params.length + (clause.kind === "catch_ref" ? 1 : 0);
}

function canInstrThrow(instr: DecodedInstr, mayThrow: ReadonlySet<number>): boolean {
  if (instr.kind === "throw" || instr.kind === "throw_ref" || instr.kind === "call_indirect") {
    return true;
  }
  return instr.kind === "call" && mayThrow.has(instr.index!);
}

function recordExceptionEdge(
  from: number,
  clause: ResolvedTryClause,
  excEdges: ExceptionEdge[],
  excEdgesFrom: ExceptionEdge[][],
  addAllEdge: (from: number, to: number) => void,
): void {
  const edge: ExceptionEdge = {
    from,
    to: clause.targetFrame.branchTarget,
    targetFrame: clause.targetFrame,
    pushedCount: clause.pushedCount,
  };
  excEdges.push(edge);
  excEdgesFrom[from]!.push(edge);
  addAllEdge(from, edge.to);
}

function emitScopeExceptionClauses(
  index: number,
  knownTag: number | undefined,
  scope: TryTableScope,
  interceptedTags: Set<number>,
  excEdges: ExceptionEdge[],
  excEdgesFrom: ExceptionEdge[][],
  addAllEdge: (from: number, to: number) => void,
): boolean {
  for (const clause of scope.clauses) {
    if (clause.kind === "catch_all" || clause.kind === "catch_all_ref") {
      recordExceptionEdge(index, clause, excEdges, excEdgesFrom, addAllEdge);
      return true;
    }
    const tag = clause.tag!;
    if (knownTag !== undefined && tag !== knownTag) continue;
    if (interceptedTags.has(tag)) continue;
    interceptedTags.add(tag);
    recordExceptionEdge(index, clause, excEdges, excEdgesFrom, addAllEdge);
    if (knownTag !== undefined) return true;
  }
  return false;
}

function emitExceptionEdgesForInstr(
  index: number,
  instr: DecodedInstr,
  activeTryScopes: readonly TryTableScope[],
  excEdges: ExceptionEdge[],
  excEdgesFrom: ExceptionEdge[][],
  addAllEdge: (from: number, to: number) => void,
): void {
  const knownTag = instr.kind === "throw" ? instr.index : undefined;
  const interceptedTags = new Set<number>();
  for (let depth = activeTryScopes.length - 1; depth >= 0; depth--) {
    const interceptedAll = emitScopeExceptionClauses(
      index,
      knownTag,
      activeTryScopes[depth]!,
      interceptedTags,
      excEdges,
      excEdgesFrom,
      addAllEdge,
    );
    if (interceptedAll) return;
  }
}

function connectNormalInstruction(
  index: number,
  last: number,
  instr: DecodedInstr,
  blockFrames: ReadonlyMap<number, ControlFrame>,
  elseFrames: ReadonlyMap<number, ControlFrame>,
  branchTargets: ReadonlyMap<number, readonly ControlFrame[]>,
  addNormal: (from: number, to: number) => void,
): void {
  if (
    instr.kind === "unreachable" ||
    instr.kind === "return" ||
    instr.kind === "return_call" ||
    instr.kind === "return_call_indirect" ||
    instr.kind === "throw" ||
    instr.kind === "throw_ref"
  ) {
    return;
  }
  if (instr.kind === "br" || instr.kind === "br_table") {
    for (const frame of branchTargets.get(index)!) addNormal(index, frame.branchTarget);
    return;
  }
  if (instr.kind === "br_if") {
    addNormal(index, index + 1);
    addNormal(index, branchTargets.get(index)![0]!.branchTarget);
    return;
  }
  if (instr.kind === "if") {
    const frame = blockFrames.get(index)!;
    addNormal(index, index + 1);
    addNormal(index, frame.elseIdx !== undefined ? frame.elseIdx + 1 : frame.endIdx + 1);
    return;
  }
  if (instr.kind === "else") {
    addNormal(index, elseFrames.get(index)!.endIdx + 1);
    return;
  }
  if (instr.kind === "end") {
    if (index < last) addNormal(index, index + 1);
    return;
  }
  addNormal(index, index + 1);
}

function openControlFrame(
  path: string,
  name: string,
  index: number,
  instr: DecodedInstr,
  model: ModuleModel,
  stack: ControlFrame[],
  tryStack: TryTableScope[],
  blockFrames: Map<number, ControlFrame>,
): void {
  const kind = instr.kind as "block" | "loop" | "if" | "try_table";
  const arity = instr.blockArity!;
  const frame: ControlFrame = {
    kind,
    startIdx: index,
    paramCount: arity.params,
    resultCount: arity.results,
    branchArity: kind === "loop" ? arity.params : arity.results,
    endIdx: -1,
    branchTarget: -1,
  };
  if (kind === "try_table" && instr.clauses) {
    const clauses = instr.clauses.map((clause) => ({
      kind: clause.kind,
      tag: clause.tag,
      targetFrame: resolveControlLabel(path, name, stack, clause.label),
      pushedCount: clausePushedCount(path, clause, model),
    }));
    tryStack.push({ startIdx: index, endIdx: -1, clauses });
  }
  stack.push(frame);
  blockFrames.set(index, frame);
}

function buildFunctionCfg(path: string, fn: DecodedFunction, model: ModuleModel): FunctionCfg {
  const { instrs, name } = fn;
  const last = instrs.length - 1;
  const root: ControlFrame = {
    kind: "func",
    startIdx: -1,
    paramCount: fn.paramCount,
    resultCount: fn.resultCount,
    branchArity: fn.resultCount,
    endIdx: last,
    branchTarget: last,
  };
  const stack: ControlFrame[] = [root];
  const tryStack: TryTableScope[] = [];
  const activeTriesPerInstr: (readonly TryTableScope[])[] = new Array(instrs.length);
  const blockFrames = new Map<number, ControlFrame>();
  const elseFrames = new Map<number, ControlFrame>();
  const endFrames = new Map<number, ControlFrame>();
  const branchTargets = new Map<number, ControlFrame[]>();

  for (let index = 0; index < instrs.length; index++) {
    const instr = instrs[index]!;
    activeTriesPerInstr[index] = tryStack.slice();
    if (
      instr.kind === "block" ||
      instr.kind === "loop" ||
      instr.kind === "if" ||
      instr.kind === "try_table"
    ) {
      openControlFrame(path, name, index, instr, model, stack, tryStack, blockFrames);
      continue;
    }
    if (instr.kind === "else") {
      const top = stack[stack.length - 1];
      assert.ok(top && top.kind === "if", `${path}: unmatched else in ${name}`);
      top.elseIdx = index;
      elseFrames.set(index, top);
      continue;
    }
    if (instr.kind === "end") {
      const frame = stack.pop();
      assert.ok(frame !== undefined, `${path}: unmatched end in ${name}`);
      frame.endIdx = index;
      frame.branchTarget = frameBranchTarget(frame, index);
      endFrames.set(index, frame);
      if (frame.kind === "try_table") tryStack.pop();
      continue;
    }
    if (instr.kind === "br" || instr.kind === "br_if") {
      branchTargets.set(index, [resolveControlLabel(path, name, stack, instr.index!)]);
      continue;
    }
    if (instr.kind === "br_table" && instr.labels) {
      branchTargets.set(
        index,
        instr.labels.map((label) => resolveControlLabel(path, name, stack, label)),
      );
    }
  }
  assert.equal(stack.length, 0, `${path}: unclosed block in ${name}`);

  const normalSucc: number[][] = Array.from({ length: instrs.length }, () => []);
  const normalPreds: number[][] = Array.from({ length: instrs.length }, () => []);
  const allSucc: number[][] = Array.from({ length: instrs.length }, () => []);
  const allPreds: number[][] = Array.from({ length: instrs.length }, () => []);
  const excEdges: ExceptionEdge[] = [];
  const excEdgesFrom: ExceptionEdge[][] = Array.from({ length: instrs.length }, () => []);

  const addAllEdge = (from: number, to: number) => {
    if (allSucc[from]!.includes(to)) return;
    allSucc[from]!.push(to);
    allPreds[to]!.push(from);
  };
  const addNormal = (from: number, to: number) => {
    if (!normalSucc[from]!.includes(to)) {
      normalSucc[from]!.push(to);
      normalPreds[to]!.push(from);
    }
    addAllEdge(from, to);
  };

  for (let index = 0; index < instrs.length; index++) {
    const instr = instrs[index]!;
    connectNormalInstruction(index, last, instr, blockFrames, elseFrames, branchTargets, addNormal);
    const activeTries = activeTriesPerInstr[index]!;
    if (activeTries.length > 0 && canInstrThrow(instr, model.mayThrow)) {
      emitExceptionEdgesForInstr(index, instr, activeTries, excEdges, excEdgesFrom, addAllEdge);
    }
  }
  return {
    normalSucc,
    normalPreds,
    allSucc,
    allPreds,
    excEdges,
    excEdgesFrom,
    blockFrames,
    elseFrames,
    endFrames,
    branchTargets,
  };
}

function reachableNodes(
  graph: readonly (readonly number[])[],
  seeds: readonly number[],
  stopAt?: ReadonlySet<number>,
): Set<number> {
  const visited = new Set<number>();
  const queue: number[] = [];
  for (const seed of seeds) {
    if (visited.has(seed)) continue;
    visited.add(seed);
    queue.push(seed);
  }
  for (let head = 0; head < queue.length; head++) {
    const current = queue[head]!;
    if (stopAt?.has(current)) continue;
    for (const next of graph[current]!) {
      if (visited.has(next)) continue;
      visited.add(next);
      queue.push(next);
    }
  }
  return visited;
}

function computeReversePostorder(
  succ: readonly (readonly number[])[],
  nodeCount: number,
): { readonly order: number[]; readonly rpoIndex: Int32Array } {
  const visited = new Uint8Array(nodeCount);
  const postorder: number[] = [];
  const stackNode: number[] = [0];
  const stackChild: number[] = [0];
  visited[0] = 1;
  while (stackNode.length > 0) {
    const top = stackNode.length - 1;
    const node = stackNode[top]!;
    const childIdx = stackChild[top]!;
    const children = succ[node]!;
    if (childIdx < children.length) {
      stackChild[top] = childIdx + 1;
      const next = children[childIdx]!;
      if (visited[next]) continue;
      visited[next] = 1;
      stackNode.push(next);
      stackChild.push(0);
      continue;
    }
    stackNode.pop();
    stackChild.pop();
    postorder.push(node);
  }
  const order = postorder.toReversed();
  const rpoIndex = new Int32Array(nodeCount).fill(-1);
  for (let idx = 0; idx < order.length; idx++) rpoIndex[order[idx]!] = idx;
  return { order, rpoIndex };
}

function intersectDominators(
  idom: Int32Array,
  rpoIndex: Int32Array,
  left: number,
  right: number,
): number {
  let finger1 = left;
  let finger2 = right;
  while (finger1 !== finger2) {
    while (rpoIndex[finger1]! > rpoIndex[finger2]!) finger1 = idom[finger1]!;
    while (rpoIndex[finger2]! > rpoIndex[finger1]!) finger2 = idom[finger2]!;
  }
  return finger1;
}

function computeNodeIdom(
  preds: readonly number[],
  idom: Int32Array,
  rpoIndex: Int32Array,
): number {
  let nextIdom = -1;
  for (const pred of preds) {
    if (idom[pred] === -1) continue;
    nextIdom = nextIdom === -1 ? pred : intersectDominators(idom, rpoIndex, pred, nextIdom);
  }
  return nextIdom;
}

function computeImmediateDominators(cfg: FunctionCfg, nodeCount: number): Int32Array {
  const { order, rpoIndex } = computeReversePostorder(cfg.allSucc, nodeCount);
  const idom = new Int32Array(nodeCount).fill(-1);
  idom[0] = 0;
  let changed = true;
  while (changed) {
    changed = false;
    for (let idx = 1; idx < order.length; idx++) {
      const node = order[idx]!;
      const nextIdom = computeNodeIdom(cfg.allPreds[node]!, idom, rpoIndex);
      if (nextIdom === -1 || idom[node] === nextIdom) continue;
      idom[node] = nextIdom;
      changed = true;
    }
  }
  return idom;
}

function dominates(idom: Int32Array, dominator: number, node: number): boolean {
  let cursor = node;
  while (cursor !== -1) {
    if (cursor === dominator) return true;
    if (cursor === 0) return false;
    cursor = idom[cursor]!;
  }
  return false;
}

function isCallInstr(instr: DecodedInstr): boolean {
  return (
    instr.kind === "call" ||
    instr.kind === "return_call" ||
    instr.kind === "call_indirect" ||
    instr.kind === "return_call_indirect"
  );
}

function landingCallSites(fn: DecodedFunction, landingTargets: ReadonlySet<number>): number[] {
  const sites: number[] = [];
  for (let index = 0; index < fn.instrs.length; index++) {
    const instr = fn.instrs[index]!;
    if (
      (instr.kind === "call" || instr.kind === "return_call") &&
      landingTargets.has(instr.index!)
    ) {
      sites.push(index);
    }
  }
  return sites;
}

function verifyFrameFreeLandingHelper(
  path: string,
  fn: DecodedFunction,
  cfg: FunctionCfg,
  sites: readonly number[],
  stackPointerGlobal: number,
  addressTaken: ReadonlySet<number>,
  exportedFuncs: ReadonlySet<number>,
): void {
  assert.ok(
    !addressTaken.has(fn.funcIndex) && !exportedFuncs.has(fn.funcIndex),
    `${path}: fork landing helper ${fn.name} must not be exported or address-taken`,
  );
  if (stackPointerGlobal >= 0) {
    const hasSpMutation = fn.instrs.some(
      (instr) => instr.kind === "global_set" && instr.index === stackPointerGlobal,
    );
    assert.ok(
      !hasSpMutation,
      `${path}: fork landing helper ${fn.name} allocates a post-snapshot stack frame`,
    );
    const readsSp = fn.instrs.some(
      (instr) => instr.kind === "global_get" && instr.index === stackPointerGlobal,
    );
    assert.ok(
      !readsSp,
      `${path}: fork landing helper ${fn.name} reads __stack_pointer`,
    );
  }
  const siteSet = new Set(sites);
  const preSeeds: number[] = [];
  const postSeeds: number[] = [];
  for (const site of sites) {
    for (const pred of cfg.allPreds[site]!) preSeeds.push(pred);
    for (const next of cfg.allSucc[site]!) postSeeds.push(next);
  }
  const preNodes = reachableNodes(cfg.allPreds, preSeeds, siteSet);
  for (const node of preNodes) {
    if (siteSet.has(node)) continue;
    assert.ok(
      !isCallInstr(fn.instrs[node]!),
      `${path}: fork landing helper ${fn.name} calls an unverified function before fork_restore`,
    );
  }
  const postNodes = reachableNodes(cfg.allSucc, postSeeds);
  for (const node of postNodes) {
    const instr = fn.instrs[node]!;
    assert.ok(
      instr.kind !== "mem_load" && instr.kind !== "mem_copy",
      `${path}: fork landing helper ${fn.name} reads linear memory after fork_restore`,
    );
    assert.ok(
      !isCallInstr(instr),
      `${path}: fork landing helper ${fn.name} calls an unverified function after fork_restore`,
    );
  }
}

// Abstract provenance lattice for EH landing caller verification:
//   0 = Bottom (unreached)
//   1 = Safe (non-stack / pre-snapshot in-frame / constants / loads / call returns)
//   2 = PreSp (non-dominating pre-snapshot SP)
//   3 = PostStack (TOP: post-snapshot stack allocation or value derived from one)
//   >= 10 = PreFrame(defIdx) = 10 + defIdx (proven dominating pre-snapshot frame base)
const PROV_BOTTOM = 0;
const PROV_SAFE = 1;
const PROV_PRE_SP = 2;
const PROV_POST_STACK = 3;
const PROV_PRE_FRAME_BASE = 10;

function isPreFrame(value: number): boolean {
  return value >= PROV_PRE_FRAME_BASE;
}

function isStackBase(value: number): boolean {
  return value === PROV_PRE_SP || value >= PROV_PRE_FRAME_BASE;
}

function joinProv(left: number, right: number): number {
  if (left === PROV_BOTTOM) return right;
  if (right === PROV_BOTTOM) return left;
  if (left === right) return left;
  if (left === PROV_POST_STACK || right === PROV_POST_STACK) return PROV_POST_STACK;
  return PROV_SAFE;
}

interface AbstractState {
  readonly locals: number[];
  readonly stack: number[];
  readonly consts: (number | undefined)[];
  sp: number;
}

function cloneState(state: AbstractState): AbstractState {
  return {
    locals: state.locals.slice(),
    stack: state.stack.slice(),
    consts: state.consts.slice(),
    sp: state.sp,
  };
}

function mergeIntoState(
  states: (AbstractState | undefined)[],
  target: number,
  incoming: AbstractState,
  queue: number[],
  inQueue: Uint8Array,
): void {
  const existing = states[target];
  if (!existing) {
    states[target] = cloneState(incoming);
    if (!inQueue[target]) {
      inQueue[target] = 1;
      queue.push(target);
    }
    return;
  }
  let changed = false;
  const nextSp = joinProv(existing.sp, incoming.sp);
  if (nextSp !== existing.sp) {
    existing.sp = nextSp;
    changed = true;
  }
  for (let index = 0; index < existing.locals.length; index++) {
    const joined = joinProv(existing.locals[index]!, incoming.locals[index]!);
    if (joined !== existing.locals[index]) {
      existing.locals[index] = joined;
      changed = true;
    }
  }
  const depth = Math.min(existing.stack.length, incoming.stack.length);
  for (let index = 0; index < depth; index++) {
    const joined = joinProv(existing.stack[index]!, incoming.stack[index]!);
    if (joined !== existing.stack[index]) {
      existing.stack[index] = joined;
      changed = true;
    }
    if (existing.consts[index] !== incoming.consts[index]) {
      existing.consts[index] = undefined;
    }
  }
  if (changed && !inQueue[target]) {
    inQueue[target] = 1;
    queue.push(target);
  }
}

interface AnalysisContext {
  readonly path: string;
  readonly fn: DecodedFunction;
  readonly cfg: FunctionCfg;
  readonly model: ModuleModel;
  readonly idom: Int32Array;
  readonly stackPointerGlobal: number;
  readonly site: number;
  readonly catchTargets: readonly number[];
  readonly catchPath: ReadonlySet<number>;
  readonly childRegion: ReadonlySet<number>;
  readonly postSnapshot: ReadonlySet<number>;
  readonly phase: "A" | "B";
  readonly frameEntryHeight: Map<ControlFrame, number>;
}

function popValue(state: AbstractState): { readonly prov: number; readonly constVal?: number } {
  const prov = state.stack.pop() ?? PROV_SAFE;
  const constVal = state.consts.pop();
  return { prov, constVal };
}

function pushValue(state: AbstractState, prov: number, constVal?: number): void {
  state.stack.push(prov);
  state.consts.push(constVal);
}

function popMany(state: AbstractState, count: number): number[] {
  const values: number[] = [];
  for (let idx = 0; idx < count; idx++) values.push(popValue(state).prov);
  return values;
}

function pushSafeMany(state: AbstractState, count: number): void {
  for (let idx = 0; idx < count; idx++) pushValue(state, PROV_SAFE);
}

function checkNoPostStack(ctx: AnalysisContext, values: readonly number[], reason: string): void {
  if (ctx.phase !== "B") return;
  for (const value of values) {
    assert.notEqual(
      value,
      PROV_POST_STACK,
      `${ctx.path}: fork landing continuation in ${ctx.fn.name} ${reason}`,
    );
  }
}

function branchStateForFrame(
  state: AbstractState,
  frame: ControlFrame,
  frameEntryHeight: ReadonlyMap<ControlFrame, number>,
): AbstractState {
  const baseHeight = frameEntryHeight.get(frame) ?? 0;
  const arity = frame.branchArity;
  const carried = arity > 0 ? state.stack.slice(Math.max(0, state.stack.length - arity)) : [];
  const carriedConsts =
    arity > 0 ? state.consts.slice(Math.max(0, state.consts.length - arity)) : [];
  const nextStack = state.stack.slice(0, baseHeight).concat(carried);
  const nextConsts = state.consts.slice(0, baseHeight).concat(carriedConsts);
  return { locals: state.locals.slice(), stack: nextStack, consts: nextConsts, sp: state.sp };
}

function dominatesLanding(ctx: AnalysisContext, dominator: number): boolean {
  if (!dominates(ctx.idom, dominator, ctx.site)) return false;
  return ctx.catchTargets.every((target) => dominates(ctx.idom, dominator, target));
}

function exceptionStateForEdge(
  ctx: AnalysisContext,
  srcInstr: DecodedInstr,
  state: AbstractState,
  edge: ExceptionEdge,
): AbstractState {
  const baseHeight = ctx.frameEntryHeight.get(edge.targetFrame) ?? 0;
  const nextStack = state.stack.slice(0, baseHeight);
  const nextConsts = state.consts.slice(0, baseHeight);
  for (let idx = 0; idx < edge.pushedCount; idx++) {
    nextStack.push(PROV_SAFE);
    nextConsts.push(undefined);
  }
  const calleeMayClobberSp =
    ctx.stackPointerGlobal >= 0 &&
    (srcInstr.kind === "call" || srcInstr.kind === "call_indirect");
  const nextSp = calleeMayClobberSp ? PROV_POST_STACK : state.sp;
  return { locals: state.locals.slice(), stack: nextStack, consts: nextConsts, sp: nextSp };
}

function evalStackArithmetic(
  ctx: AnalysisContext,
  index: number,
  isSub: boolean,
  lhs: { readonly prov: number; readonly constVal?: number },
  rhs: { readonly prov: number; readonly constVal?: number },
): number {
  if (lhs.prov === PROV_POST_STACK || rhs.prov === PROV_POST_STACK) return PROV_POST_STACK;
  const isAllocation =
    (isSub && isStackBase(lhs.prov)) ||
    (!isSub && isStackBase(lhs.prov) && rhs.constVal !== undefined && rhs.constVal < 0) ||
    (!isSub && isStackBase(rhs.prov) && lhs.constVal !== undefined && lhs.constVal < 0);
  if (!isAllocation) return PROV_SAFE;
  if (ctx.phase === "B") return PROV_SAFE;
  const isConstOffsetFromPreFrame =
    (isSub && isPreFrame(lhs.prov) && rhs.constVal !== undefined && rhs.constVal >= 0) ||
    (!isSub && isPreFrame(lhs.prov) && rhs.constVal !== undefined && rhs.constVal < 0) ||
    (!isSub && isPreFrame(rhs.prov) && lhs.constVal !== undefined && lhs.constVal < 0);
  if (
    !ctx.childRegion.has(index) &&
    isConstOffsetFromPreFrame &&
    dominates(ctx.idom, index, ctx.site)
  ) {
    return PROV_PRE_FRAME_BASE + index;
  }
  if (ctx.postSnapshot.has(index)) return PROV_POST_STACK;
  return dominatesLanding(ctx, index) ? PROV_PRE_FRAME_BASE + index : PROV_PRE_SP;
}

function handleGlobalSet(ctx: AnalysisContext, index: number, state: AbstractState): void {
  const { prov } = popValue(state);
  const instr = ctx.fn.instrs[index]!;
  if (instr.index !== ctx.stackPointerGlobal) return;
  if (ctx.phase === "B") {
    assert.notEqual(
      prov,
      PROV_POST_STACK,
      `${ctx.path}: fork landing continuation in ${ctx.fn.name} writes post-snapshot stack address to __stack_pointer`,
    );
    state.sp = isPreFrame(prov) ? prov : PROV_PRE_SP;
    return;
  }
  if (ctx.catchPath.has(index)) {
    assert.ok(
      isPreFrame(prov),
      `${ctx.path}: fork landing path in ${ctx.fn.name} writes non-pre-snapshot value to __stack_pointer before fork_restore`,
    );
    state.sp = prov;
    return;
  }
  if (ctx.childRegion.has(index)) {
    if (isPreFrame(prov)) {
      state.sp = prov;
      return;
    }
    state.sp = PROV_POST_STACK;
    const prev = index > 0 ? ctx.fn.instrs[index - 1] : undefined;
    if (prev && (prev.kind === "local_get" || prev.kind === "local_tee")) {
      state.locals[prev.index!] = PROV_POST_STACK;
    }
    return;
  }
  if (prov === PROV_POST_STACK) {
    state.sp = PROV_POST_STACK;
    return;
  }
  state.sp = isPreFrame(prov) ? prov : PROV_PRE_SP;
}

function checkSpNormalized(ctx: AnalysisContext, state: AbstractState, reason: string): void {
  if (ctx.phase !== "B" || ctx.stackPointerGlobal < 0) return;
  assert.notEqual(
    state.sp,
    PROV_POST_STACK,
    `${ctx.path}: fork landing continuation in ${ctx.fn.name} ${reason}`,
  );
}

function handleCallOrMem(ctx: AnalysisContext, index: number, state: AbstractState): boolean {
  const instr = ctx.fn.instrs[index]!;
  if (instr.kind === "call" || instr.kind === "return_call") {
    const sig = ctx.model.types[ctx.model.funcTypes[instr.index!]!]!;
    const args = popMany(state, sig.params.length);
    checkNoPostStack(ctx, args, "passes a post-snapshot stack address to a callee");
    if (instr.kind === "return_call" || index !== ctx.site) {
      checkSpNormalized(ctx, state, "calls a function with an unnormalized __stack_pointer");
    }
    if (instr.kind === "call") pushSafeMany(state, sig.results.length);
    return true;
  }
  if (instr.kind === "call_indirect" || instr.kind === "return_call_indirect") {
    const sig = ctx.model.types[instr.index!]!;
    const args = popMany(state, sig.params.length + 1);
    checkNoPostStack(ctx, args, "passes a post-snapshot stack address to an indirect callee");
    checkSpNormalized(ctx, state, "calls an indirect function with an unnormalized __stack_pointer");
    if (instr.kind === "call_indirect") pushSafeMany(state, sig.results.length);
    return true;
  }
  if (instr.kind === "mem_load") {
    const args = popMany(state, instr.pops ?? 1);
    checkNoPostStack(ctx, args, "reads linear memory through a post-snapshot stack address");
    pushSafeMany(state, instr.pushes ?? 1);
    return true;
  }
  if (instr.kind === "mem_store") {
    const args = popMany(state, instr.pops ?? 2);
    checkNoPostStack(ctx, args, "writes linear memory using a post-snapshot stack address");
    return true;
  }
  if (instr.kind === "mem_copy") {
    const args = popMany(state, instr.pops ?? 3);
    checkNoPostStack(ctx, args, "copies linear memory using a post-snapshot stack address");
    return true;
  }
  return false;
}

function applyNonControlEffect(ctx: AnalysisContext, index: number, state: AbstractState): void {
  const instr = ctx.fn.instrs[index]!;
  if (handleCallOrMem(ctx, index, state)) return;
  if (instr.kind === "local_get") {
    pushValue(state, state.locals[instr.index!] ?? PROV_SAFE);
    return;
  }
  if (instr.kind === "local_set") {
    state.locals[instr.index!] = popValue(state).prov;
    return;
  }
  if (instr.kind === "local_tee") {
    const value = popValue(state);
    state.locals[instr.index!] = value.prov;
    pushValue(state, value.prov, value.constVal);
    return;
  }
  if (instr.kind === "global_get") {
    if (instr.index !== ctx.stackPointerGlobal) {
      pushValue(state, PROV_SAFE);
      return;
    }
    if (ctx.phase === "B") {
      pushValue(state, state.sp);
      return;
    }
    if (ctx.postSnapshot.has(index) || state.sp === PROV_POST_STACK) {
      pushValue(state, state.sp);
      return;
    }
    pushValue(state, dominatesLanding(ctx, index) ? PROV_PRE_FRAME_BASE + index : PROV_PRE_SP);
    return;
  }
  if (instr.kind === "global_set") {
    handleGlobalSet(ctx, index, state);
    return;
  }
  if (instr.kind === "i32_const") {
    pushValue(state, PROV_SAFE, instr.constValue);
    return;
  }
  if (instr.kind === "i32_add" || instr.kind === "i32_sub") {
    const rhs = popValue(state);
    const lhs = popValue(state);
    pushValue(state, evalStackArithmetic(ctx, index, instr.kind === "i32_sub", lhs, rhs));
    return;
  }
  if (instr.kind === "select") {
    popValue(state);
    const val2 = popValue(state).prov;
    const val1 = popValue(state).prov;
    pushValue(state, joinProv(val1, val2));
    return;
  }
  if (instr.kind === "drop") {
    popValue(state);
    return;
  }
  if (instr.kind === "other") {
    const operands = popMany(state, instr.pops ?? 0);
    const tainted = operands.includes(PROV_POST_STACK);
    for (let idx = 0; idx < (instr.pushes ?? 0); idx++) {
      pushValue(state, tainted ? PROV_POST_STACK : PROV_SAFE);
    }
  }
}

function propagateControlSuccessors(
  ctx: AnalysisContext,
  index: number,
  state: AbstractState,
  states: (AbstractState | undefined)[],
  queue: number[],
  inQueue: Uint8Array,
): void {
  const instr = ctx.fn.instrs[index]!;
  if (
    instr.kind === "block" ||
    instr.kind === "loop" ||
    instr.kind === "if" ||
    instr.kind === "try_table"
  ) {
    const frame = ctx.cfg.blockFrames.get(index)!;
    if (instr.kind === "if") popValue(state);
    ctx.frameEntryHeight.set(frame, Math.max(0, state.stack.length - frame.paramCount));
    for (const next of ctx.cfg.normalSucc[index]!) {
      mergeIntoState(states, next, state, queue, inQueue);
    }
    return;
  }
  if (instr.kind === "else") {
    const frame = ctx.cfg.elseFrames.get(index)!;
    const nextState = branchStateForFrame(state, frame, ctx.frameEntryHeight);
    const exitTarget = frame.endIdx + 1;
    if (exitTarget < ctx.fn.instrs.length) {
      mergeIntoState(states, exitTarget, nextState, queue, inQueue);
    }
    return;
  }
  if (instr.kind === "br" || instr.kind === "br_table") {
    if (instr.kind === "br_table") popValue(state);
    for (const frame of ctx.cfg.branchTargets.get(index)!) {
      const targetState = branchStateForFrame(state, frame, ctx.frameEntryHeight);
      mergeIntoState(states, frame.branchTarget, targetState, queue, inQueue);
    }
    return;
  }
  if (instr.kind === "br_if") {
    popValue(state);
    const frame = ctx.cfg.branchTargets.get(index)![0]!;
    const targetState = branchStateForFrame(state, frame, ctx.frameEntryHeight);
    mergeIntoState(states, frame.branchTarget, targetState, queue, inQueue);
    mergeIntoState(states, index + 1, state, queue, inQueue);
    return;
  }
  if (instr.kind === "throw" || instr.kind === "throw_ref") {
    if (instr.kind === "throw") {
      const sig = ctx.model.types[ctx.model.tagTypes[instr.index!]!]!;
      popMany(state, sig.params.length);
    } else {
      popValue(state);
    }
    return;
  }
  if (instr.kind === "return") {
    checkSpNormalized(ctx, state, "returns with an unnormalized __stack_pointer");
    return;
  }
  if (instr.kind === "unreachable") return;
  if (instr.kind === "end" && index === ctx.fn.instrs.length - 1) {
    checkSpNormalized(ctx, state, "returns with an unnormalized __stack_pointer");
    return;
  }
  for (const next of ctx.cfg.normalSucc[index]!) {
    mergeIntoState(states, next, state, queue, inQueue);
  }
}

function propagateExceptionEdges(
  ctx: AnalysisContext,
  index: number,
  preState: AbstractState,
  states: (AbstractState | undefined)[],
  queue: number[],
  inQueue: Uint8Array,
): void {
  const srcInstr = ctx.fn.instrs[index]!;
  for (const edge of ctx.cfg.excEdgesFrom[index]!) {
    const excState = exceptionStateForEdge(ctx, srcInstr, preState, edge);
    mergeIntoState(states, edge.to, excState, queue, inQueue);
  }
}

function runAbstractWorklist(
  ctx: AnalysisContext,
  seedNode: number,
  seedState: AbstractState,
  includeExceptions: boolean,
): (AbstractState | undefined)[] {
  const count = ctx.fn.instrs.length;
  const states: (AbstractState | undefined)[] = new Array(count);
  const inQueue = new Uint8Array(count);
  const queue: number[] = [];
  mergeIntoState(states, seedNode, seedState, queue, inQueue);

  for (let head = 0; head < queue.length; head++) {
    const index = queue[head]!;
    inQueue[index] = 0;
    const preState = states[index]!;
    if (includeExceptions) {
      propagateExceptionEdges(ctx, index, preState, states, queue, inQueue);
    }
    const postState = cloneState(preState);
    applyNonControlEffect(ctx, index, postState);
    propagateControlSuccessors(ctx, index, postState, states, queue, inQueue);
  }
  return states;
}

function dominatesAll(
  idom: Int32Array,
  dominator: number,
  site: number,
  catchTargets: readonly number[],
): boolean {
  if (!dominates(idom, dominator, site)) return false;
  return catchTargets.every((target) => dominates(idom, dominator, target));
}

function enclosingScopesForSite(cfg: FunctionCfg, site: number): readonly ControlFrame[] {
  const scopes: ControlFrame[] = [];
  for (const frame of cfg.blockFrames.values()) {
    if (frame.kind !== "try_table" && frame.kind !== "loop") continue;
    if (frame.startIdx < site && site < frame.endIdx) scopes.push(frame);
  }
  return scopes;
}

function insideAnyScope(index: number, scopes: readonly ControlFrame[]): boolean {
  for (const scope of scopes) {
    if (index > scope.startIdx && index < scope.endIdx) return true;
  }
  return false;
}

function collectChildSeeds(
  fn: DecodedFunction,
  cfg: FunctionCfg,
  model: ModuleModel,
  site: number,
  scopes: readonly ControlFrame[],
): number[] {
  const seeds = cfg.normalSucc[site]!.slice();
  for (let index = 0; index < fn.instrs.length; index++) {
    const instr = fn.instrs[index]!;
    if (instr.kind !== "call" || instr.index !== model.forkBeginIndex) continue;
    if (scopes.length > 0 && !insideAnyScope(index, scopes)) continue;
    for (const next of cfg.normalSucc[index]!) seeds.push(next);
  }
  return seeds;
}

function verifyEhLandingSite(
  path: string,
  fn: DecodedFunction,
  cfg: FunctionCfg,
  model: ModuleModel,
  idom: Int32Array,
  entryReachable: ReadonlySet<number>,
  site: number,
  siteSet: ReadonlySet<number>,
  catchTargets: readonly number[],
  stackPointerGlobal: number,
): void {
  const catchTargetSet = new Set(catchTargets);
  const scopes = enclosingScopesForSite(cfg, site);

  const catchPath = new Set<number>();
  const bwdSite = reachableNodes(cfg.normalPreds, cfg.normalPreds[site]!, siteSet);
  for (const catchTarget of catchTargets) {
    const fwdCatch = reachableNodes(cfg.normalSucc, [catchTarget], siteSet);
    for (const node of fwdCatch) {
      if (!siteSet.has(node) && bwdSite.has(node)) catchPath.add(node);
    }
  }

  const excSources: number[] = [];
  for (const edge of cfg.excEdges) {
    if (catchTargetSet.has(edge.to) && entryReachable.has(edge.from)) excSources.push(edge.from);
  }
  const bwdFromExc = reachableNodes(cfg.allPreds, excSources, catchTargetSet);
  const childSeeds = collectChildSeeds(fn, cfg, model, site, scopes);
  const fwdChild = reachableNodes(cfg.allSucc, childSeeds, catchTargetSet);
  const hasSeededExc = excSources.some((src) => fwdChild.has(src));
  const childRegion = new Set<number>();
  for (const node of bwdFromExc) {
    if (catchPath.has(node) || dominatesAll(idom, node, site, catchTargets)) continue;
    if (!hasSeededExc || fwdChild.has(node)) {
      childRegion.add(node);
    }
  }
  const postSnapshot = new Set<number>(catchPath);
  for (const node of childRegion) postSnapshot.add(node);

  const frameEntryHeight = new Map<ControlFrame, number>();
  const entryState: AbstractState = {
    locals: new Array<number>(fn.localCount).fill(PROV_SAFE),
    stack: [],
    consts: [],
    sp: PROV_PRE_SP,
  };
  const ctxA: AnalysisContext = {
    path,
    fn,
    cfg,
    model,
    idom,
    stackPointerGlobal,
    site,
    catchTargets,
    catchPath,
    childRegion,
    postSnapshot,
    phase: "A",
    frameEntryHeight,
  };
  const statesA = runAbstractWorklist(ctxA, 0, entryState, true);

  const landingStates: (AbstractState | undefined)[] = new Array(fn.instrs.length);
  const scratchInQueue = new Uint8Array(fn.instrs.length);
  for (const pred of cfg.normalPreds[site]!) {
    if (!catchPath.has(pred)) continue;
    const predPre = statesA[pred];
    if (!predPre) continue;
    const predPost = cloneState(predPre);
    applyNonControlEffect(ctxA, pred, predPost);
    propagateControlSuccessors(ctxA, pred, predPost, landingStates, [], scratchInQueue);
  }
  const landingState = landingStates[site];
  assert.ok(
    landingState !== undefined,
    `${path}: fork landing site in ${fn.name} has no reachable catch-to-landing execution path`,
  );

  const ctxB: AnalysisContext = {
    ...ctxA,
    phase: "B",
  };
  runAbstractWorklist(ctxB, site, landingState, true);
}

function reachesOtherLandingSite(
  forward: ReadonlySet<number>,
  site: number,
  siteSet: ReadonlySet<number>,
): boolean {
  for (const other of siteSet) {
    if (other !== site && forward.has(other)) return true;
  }
  return false;
}

function reachableCatchTargetsForSite(
  cfg: FunctionCfg,
  entryReachable: ReadonlySet<number>,
  site: number,
  siteSet: ReadonlySet<number>,
): number[] {
  const scopes = enclosingScopesForSite(cfg, site);
  const fwdFromSite = reachableNodes(cfg.allSucc, cfg.normalSucc[site]!);
  const targets = new Set<number>();
  for (const edge of cfg.excEdges) {
    if (!entryReachable.has(edge.from) || targets.has(edge.to)) continue;
    const forward = reachableNodes(cfg.normalSucc, [edge.to], siteSet);
    if (!forward.has(site)) continue;
    const belongsToSite =
      scopes.length === 0 ||
      fwdFromSite.has(edge.from) ||
      insideAnyScope(edge.from, scopes) ||
      !reachesOtherLandingSite(forward, site, siteSet);
    if (belongsToSite) targets.add(edge.to);
  }
  return Array.from(targets);
}

function isEhLandingConnected(
  cfg: FunctionCfg,
  entryReachable: ReadonlySet<number>,
  sites: readonly number[],
): boolean {
  if (sites.length === 0) return false;
  const siteSet = new Set(sites);
  return sites.every((site) => {
    if (!entryReachable.has(site)) return false;
    return reachableCatchTargetsForSite(cfg, entryReachable, site, siteSet).length > 0;
  });
}

function verifyEhLandingFunction(
  path: string,
  fn: DecodedFunction,
  cfg: FunctionCfg,
  model: ModuleModel,
  entryReachable: ReadonlySet<number>,
  sites: readonly number[],
  stackPointerGlobal: number,
): void {
  const idom = computeImmediateDominators(cfg, fn.instrs.length);
  const siteSet = new Set(sites);
  for (const site of sites) {
    const catchTargets = reachableCatchTargetsForSite(cfg, entryReachable, site, siteSet);
    assert.ok(
      catchTargets.length > 0,
      `${path}: fork landing site in ${fn.name} is not reachable from a real SjLj exception edge`,
    );
    verifyEhLandingSite(
      path,
      fn,
      cfg,
      model,
      idom,
      entryReachable,
      site,
      siteSet,
      catchTargets,
      stackPointerGlobal,
    );
  }
}

interface CallGraphState {
  readonly path: string;
  readonly model: ModuleModel;
  readonly stackPointerGlobal: number;
  readonly addressTaken: ReadonlySet<number>;
  readonly exportedFuncs: ReadonlySet<number>;
  readonly startFunc: number | undefined;
  readonly cfgs: Map<number, FunctionCfg>;
  readonly entryReachables: Map<number, Set<number>>;
  readonly verifiedHelpers: Set<number>;
  readonly verifiedEhFunctions: Set<number>;
  readonly landingTargets: Set<number>;
  readonly frontier: number[];
}

function cfgForFunction(state: CallGraphState, fn: DecodedFunction): FunctionCfg {
  const cached = state.cfgs.get(fn.funcIndex);
  if (cached) return cached;
  const built = buildFunctionCfg(state.path, fn, state.model);
  state.cfgs.set(fn.funcIndex, built);
  return built;
}

function entryReachableForFunction(
  state: CallGraphState,
  fn: DecodedFunction,
  cfg: FunctionCfg,
): Set<number> {
  const cached = state.entryReachables.get(fn.funcIndex);
  if (cached) return cached;
  const computed = reachableNodes(cfg.allSucc, [0]);
  state.entryReachables.set(fn.funcIndex, computed);
  return computed;
}

function classifyLandingCaller(state: CallGraphState, fn: DecodedFunction): void {
  assert.ok(
    !state.verifiedHelpers.has(fn.funcIndex),
    `${state.path}: recursive fork landing helper cycle involving ${fn.name}`,
  );
  const cfg = cfgForFunction(state, fn);
  const entryReachable = entryReachableForFunction(state, fn, cfg);
  const allSites = landingCallSites(fn, state.landingTargets);
  if (isEhLandingConnected(cfg, entryReachable, allSites)) {
    verifyEhLandingFunction(
      state.path,
      fn,
      cfg,
      state.model,
      entryReachable,
      allSites,
      state.stackPointerGlobal,
    );
    state.verifiedEhFunctions.add(fn.funcIndex);
    return;
  }
  state.verifiedEhFunctions.delete(fn.funcIndex);
  assert.notEqual(
    state.startFunc,
    fn.funcIndex,
    `${state.path}: fork landing helper ${fn.name} must not be the start function`,
  );
  verifyFrameFreeLandingHelper(
    state.path,
    fn,
    cfg,
    allSites,
    state.stackPointerGlobal,
    state.addressTaken,
    state.exportedFuncs,
  );
  state.verifiedHelpers.add(fn.funcIndex);
  state.landingTargets.add(fn.funcIndex);
  state.frontier.push(fn.funcIndex);
}

function verifyForkCallGraph(
  path: string,
  model: ModuleModel,
  forkRestoreIndex: number,
  stackPointerGlobal: number,
  addressTaken: ReadonlySet<number>,
  exportedFuncs: ReadonlySet<number>,
  startFunc: number | undefined,
): void {
  assert.ok(
    !addressTaken.has(forkRestoreIndex) &&
      !exportedFuncs.has(forkRestoreIndex) &&
      startFunc !== forkRestoreIndex,
    `${path}: runtime_proc.fork_restore must not be exported, address-taken, or the start function`,
  );
  const state: CallGraphState = {
    path,
    model,
    stackPointerGlobal,
    addressTaken,
    exportedFuncs,
    startFunc,
    cfgs: new Map(),
    entryReachables: new Map(),
    verifiedHelpers: new Set(),
    verifiedEhFunctions: new Set(),
    landingTargets: new Set([forkRestoreIndex]),
    frontier: [forkRestoreIndex],
  };

  for (let head = 0; head < state.frontier.length; head++) {
    const target = state.frontier[head]!;
    const targetOnly = new Set([target]);
    let callerCount = 0;
    for (const fn of model.functions) {
      if (landingCallSites(fn, targetOnly).length === 0) continue;
      callerCount++;
      classifyLandingCaller(state, fn);
    }
    const missingMessage =
      target === forkRestoreIndex
        ? `${path}: no function calls runtime_proc.fork_restore`
        : `${path}: fork landing helper (func ${target}) is disconnected from any standard EH try_table caller`;
    assert.ok(callerCount > 0, missingMessage);
  }
  assert.ok(
    state.verifiedEhFunctions.size > 0,
    `${path}: fork_restore is not connected to any standard EH try_table catch`,
  );
}


/**
 * Layer 3 binary verification for Waffle's opt-in C fork-to-exec profile:
 * decodes Wasm sections, import ABI signatures, exception-edge CFG, and abstract
 * stack-frame provenance directly to enforce standard exnref EH connectivity,
 * immutable global/data/element/table state, frame-free out-of-line landing helpers,
 * and pre-snapshot frame provenance across EH landing continuations.
 */
export function verifyForkProfile(
  path: string,
  bytes: Uint8Array,
  module: WebAssembly.Module,
  mode?: ForkProfileVerification,
): void {
  if (mode === undefined) return;
  if (mode === "none") {
    const imported = WebAssembly.Module.imports(module)
      .filter((entry) => entry.module === "runtime_proc")
      .map((entry) => entry.name);
    for (const name of forkProfileImports) {
      assert.ok(
        !imported.includes(name),
        `${path}: non-fork guest must not import runtime_proc.${name}`,
      );
    }
    return;
  }
  const parsed = parseForkModule(path, bytes);
  const model: ModuleModel = {
    types: parsed.types,
    funcTypes: parsed.funcTypes,
    tagTypes: parsed.tagTypes,
    functions: parsed.functions,
    forkBeginIndex: parsed.forkBeginIndex,
    mayThrow: computeMayThrow(parsed.functions),
  };
  verifyForkCallGraph(
    path,
    model,
    parsed.forkRestoreIndex,
    parsed.stackPointerGlobal,
    parsed.addressTaken,
    parsed.exportedFuncs,
    parsed.startFunc,
  );
}
