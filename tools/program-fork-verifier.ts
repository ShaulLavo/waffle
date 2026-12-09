// Layer 3 fail-closed Wasm binary verifier for Waffle's opt-in C fork-to-exec profile.
import assert from "node:assert/strict";
import {
  buildFunctionCfg,
  InstrKind,
  computeMayThrow,
  forkProfileImports,
  parseForkModule,
  reachableNodes,
  type ControlFrame,
  type DecodedFunction,
  type DecodedInstr,
  type ExceptionEdge,
  type FunctionCfg,
  type ModuleModel,
} from "./program-fork-wasm.ts";
import { WasmImportModule } from "./wasm-format.ts";

export const ForkProfileMode = { Required: "required", None: "none" } as const;
export type ForkProfileVerification = (typeof ForkProfileMode)[keyof typeof ForkProfileMode];

function isCallInstr(instr: DecodedInstr): boolean {
  return (
    instr.kind === InstrKind.Call ||
    instr.kind === InstrKind.ReturnCall ||
    instr.kind === InstrKind.CallIndirect ||
    instr.kind === InstrKind.ReturnCallIndirect
  );
}

function landingCallSites(fn: DecodedFunction, landingTargets: ReadonlySet<number>): number[] {
  const sites: number[] = [];
  for (let index = 0; index < fn.instrs.length; index++) {
    const instr = fn.instrs[index]!;
    if (
      (instr.kind === InstrKind.Call || instr.kind === InstrKind.ReturnCall) &&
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
      (instr) => instr.kind === InstrKind.GlobalSet && instr.index === stackPointerGlobal,
    );
    assert.ok(
      !hasSpMutation,
      `${path}: fork landing helper ${fn.name} allocates a post-snapshot stack frame`,
    );
    const readsSp = fn.instrs.some(
      (instr) => instr.kind === InstrKind.GlobalGet && instr.index === stackPointerGlobal,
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
      instr.kind !== InstrKind.MemLoad && instr.kind !== InstrKind.MemCopy,
      `${path}: fork landing helper ${fn.name} reads linear memory after fork_restore`,
    );
    assert.ok(
      !isCallInstr(instr),
      `${path}: fork landing helper ${fn.name} calls an unverified function after fork_restore`,
    );
  }
}

// Abstract provenance lattice for snapshot-relative EH landing verification:
//   0 = Bottom (unreached)
//   1 = Safe (non-stack scalar / heap / call return)
//   2 = DynPre (pre-snapshot stack address with unknown offset)
//   3 = PostStack (TOP: post-snapshot child frame or clobbered/unnormalized SP)
//   [500_000_000 .. 1_500_000_000] = Offset(d) = PROV_OFFSET_ZERO + d (exact offset from entry SP)
const PROV_BOTTOM = 0;
const PROV_SAFE = 1;
const PROV_DYN_PRE = 2;
const PROV_POST_STACK = 3;
const PROV_OFFSET_MIN = 500_000_000;
const PROV_OFFSET_ZERO = 1_000_000_000;
const PROV_OFFSET_MAX = 1_500_000_000;

function isOffsetProv(value: number): boolean {
  return value >= PROV_OFFSET_MIN && value <= PROV_OFFSET_MAX;
}

function offsetFromProv(value: number): number {
  return value - PROV_OFFSET_ZERO;
}

function provFromOffset(offset: number): number {
  const encoded = PROV_OFFSET_ZERO + offset;
  if (encoded < PROV_OFFSET_MIN || encoded > PROV_OFFSET_MAX) return PROV_DYN_PRE;
  return encoded;
}

function isStackBase(value: number): boolean {
  return value === PROV_DYN_PRE || isOffsetProv(value);
}

function joinProv(left: number, right: number): number {
  if (left === PROV_BOTTOM) return right;
  if (right === PROV_BOTTOM) return left;
  if (left === right) return left;
  if (left === PROV_POST_STACK || right === PROV_POST_STACK) return PROV_POST_STACK;
  if (isStackBase(left) || isStackBase(right)) return PROV_DYN_PRE;
  return PROV_SAFE;
}

interface AbstractState {
  readonly locals: number[];
  readonly localConsts: (number | undefined)[];
  readonly stack: number[];
  readonly consts: (number | undefined)[];
  readonly tryEntrySp: number[];
  sp: number;
  restoreTargetOffset: number | undefined;
}

function cloneState(state: AbstractState): AbstractState {
  return {
    locals: state.locals.slice(),
    localConsts: state.localConsts.slice(),
    stack: state.stack.slice(),
    consts: state.consts.slice(),
    tryEntrySp: state.tryEntrySp.slice(),
    sp: state.sp,
    restoreTargetOffset: state.restoreTargetOffset,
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
  if (
    existing.restoreTargetOffset !== undefined &&
    existing.restoreTargetOffset !== incoming.restoreTargetOffset
  ) {
    existing.restoreTargetOffset = undefined;
    changed = true;
  }
  for (let index = 0; index < existing.locals.length; index++) {
    const joined = joinProv(existing.locals[index]!, incoming.locals[index]!);
    if (joined !== existing.locals[index]) {
      existing.locals[index] = joined;
      changed = true;
    }
    if (
      existing.localConsts[index] !== undefined &&
      existing.localConsts[index] !== incoming.localConsts[index]
    ) {
      existing.localConsts[index] = undefined;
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
    if (existing.consts[index] !== undefined && existing.consts[index] !== incoming.consts[index]) {
      existing.consts[index] = undefined;
      changed = true;
    }
  }
  for (let index = 0; index < existing.tryEntrySp.length; index++) {
    const joined = joinProv(existing.tryEntrySp[index]!, incoming.tryEntrySp[index]!);
    if (joined !== existing.tryEntrySp[index]) {
      existing.tryEntrySp[index] = joined;
      changed = true;
    }
  }
  if (changed && !inQueue[target]) {
    inQueue[target] = 1;
    queue.push(target);
  }
}

const AnalysisMode = {
  Pre: "pre",
  Child: "child",
  Catch: "catch",
  Restored: "restored",
} as const;
type AnalysisMode = (typeof AnalysisMode)[keyof typeof AnalysisMode];

interface AnalysisContext {
  readonly path: string;
  readonly fn: DecodedFunction;
  readonly cfg: FunctionCfg;
  readonly model: ModuleModel;
  readonly stackPointerGlobal: number;
  readonly site: number;
  readonly mode: AnalysisMode;
  readonly snapOffset: number;
  readonly expectedOffset: number;
  readonly preFrameOffsets: Set<number>;
  readonly tryIndexByStart: ReadonlyMap<number, number>;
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
  if (ctx.mode !== AnalysisMode.Catch && ctx.mode !== AnalysisMode.Restored) return;
  const phaseLabel = ctx.mode === AnalysisMode.Catch ? "path" : "continuation";
  for (const value of values) {
    assert.notEqual(
      value,
      PROV_POST_STACK,
      `${ctx.path}: fork landing ${phaseLabel} in ${ctx.fn.name} ${reason}`,
    );
    if (ctx.mode === AnalysisMode.Catch) {
      const belowSnapshot = isOffsetProv(value) && offsetFromProv(value) < ctx.snapOffset;
      assert.ok(
        value !== PROV_DYN_PRE && !belowSnapshot,
        `${ctx.path}: fork landing ${phaseLabel} in ${ctx.fn.name} ${reason}`,
      );
    }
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
  return {
    locals: state.locals.slice(),
    localConsts: state.localConsts.slice(),
    stack: nextStack,
    consts: nextConsts,
    tryEntrySp: state.tryEntrySp.slice(),
    sp: state.sp,
    restoreTargetOffset: state.restoreTargetOffset,
  };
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
    (srcInstr.kind === InstrKind.Call || srcInstr.kind === InstrKind.CallIndirect);
  let nextSp = state.sp;
  let restoreTargetOffset = state.restoreTargetOffset;
  if (calleeMayClobberSp) {
    nextSp = ctx.mode === AnalysisMode.Pre ? PROV_DYN_PRE : PROV_POST_STACK;
    if (ctx.mode === AnalysisMode.Restored) {
      const slot = ctx.tryIndexByStart.get(edge.tryStartIdx);
      const entrySp = slot === undefined ? PROV_BOTTOM : state.tryEntrySp[slot]!;
      restoreTargetOffset = isOffsetProv(entrySp) ? offsetFromProv(entrySp) : undefined;
    }
  } else if (ctx.mode === AnalysisMode.Restored && isOffsetProv(state.sp)) {
    restoreTargetOffset = offsetFromProv(state.sp);
  }
  return {
    locals: state.locals.slice(),
    localConsts: state.localConsts.slice(),
    stack: nextStack,
    consts: nextConsts,
    tryEntrySp: state.tryEntrySp.slice(),
    sp: nextSp,
    restoreTargetOffset,
  };
}

function evalOffsetArithmetic(
  ctx: AnalysisContext,
  isSub: boolean,
  baseOffset: number,
  constOperand: number,
): number {
  const next = isSub ? baseOffset - constOperand : baseOffset + constOperand;
  if (
    (ctx.mode === AnalysisMode.Child || ctx.mode === AnalysisMode.Catch) &&
    next < ctx.snapOffset
  ) {
    return PROV_POST_STACK;
  }
  return provFromOffset(next);
}

function evalStackArithmetic(
  ctx: AnalysisContext,
  isSub: boolean,
  lhs: { readonly prov: number; readonly constVal?: number },
  rhs: { readonly prov: number; readonly constVal?: number },
): number {
  if (lhs.prov === PROV_POST_STACK || rhs.prov === PROV_POST_STACK) return PROV_POST_STACK;
  if (isOffsetProv(lhs.prov) && rhs.constVal !== undefined) {
    return evalOffsetArithmetic(ctx, isSub, offsetFromProv(lhs.prov), rhs.constVal);
  }
  if (!isSub && isOffsetProv(rhs.prov) && lhs.constVal !== undefined) {
    return evalOffsetArithmetic(ctx, false, offsetFromProv(rhs.prov), lhs.constVal);
  }
  if (isStackBase(lhs.prov) || (!isSub && isStackBase(rhs.prov))) {
    return ctx.mode === AnalysisMode.Child || ctx.mode === AnalysisMode.Catch
      ? PROV_POST_STACK
      : PROV_DYN_PRE;
  }
  return PROV_SAFE;
}

function isValidPreFrameWrite(
  prov: number,
  minOffset: number,
  preFrameOffsets: ReadonlySet<number>,
): boolean {
  if (!isOffsetProv(prov)) return false;
  const offset = offsetFromProv(prov);
  return offset >= minOffset && preFrameOffsets.has(offset);
}

function handleGlobalSet(ctx: AnalysisContext, index: number, state: AbstractState): void {
  const { prov } = popValue(state);
  const instr = ctx.fn.instrs[index]!;
  if (instr.index !== ctx.stackPointerGlobal) return;
  if (ctx.mode === AnalysisMode.Pre) {
    if (isOffsetProv(prov)) ctx.preFrameOffsets.add(offsetFromProv(prov));
    state.sp = prov;
    return;
  }
  if (ctx.mode === AnalysisMode.Catch) {
    assert.ok(
      isValidPreFrameWrite(prov, ctx.snapOffset, ctx.preFrameOffsets),
      `${ctx.path}: fork landing path in ${ctx.fn.name} writes non-pre-snapshot value to __stack_pointer before fork_restore`,
    );
    state.sp = prov;
    return;
  }
  if (ctx.mode === AnalysisMode.Child) {
    if (isOffsetProv(prov) && offsetFromProv(prov) >= ctx.snapOffset) {
      state.sp = prov;
      return;
    }
    state.sp = PROV_POST_STACK;
    const prev = index > 0 ? ctx.fn.instrs[index - 1] : undefined;
    if (prev && (prev.kind === InstrKind.LocalGet || prev.kind === InstrKind.LocalTee)) {
      state.locals[prev.index!] = PROV_POST_STACK;
      state.localConsts[prev.index!] = undefined;
    }
    return;
  }
  assert.notEqual(
    prov,
    PROV_POST_STACK,
    `${ctx.path}: fork landing continuation in ${ctx.fn.name} writes post-snapshot stack address to __stack_pointer`,
  );
  if (state.sp === PROV_POST_STACK) {
    const matchesTarget =
      isOffsetProv(prov) &&
      (offsetFromProv(prov) === 0 || offsetFromProv(prov) === state.restoreTargetOffset);
    if (matchesTarget) {
      state.sp = prov;
      state.restoreTargetOffset = undefined;
    }
    return;
  }
  state.sp = isOffsetProv(prov) ? prov : PROV_DYN_PRE;
  state.restoreTargetOffset = undefined;
}

function checkSpNormalized(ctx: AnalysisContext, state: AbstractState, reason: string): void {
  if (ctx.mode !== AnalysisMode.Restored || ctx.stackPointerGlobal < 0) return;
  assert.ok(
    isOffsetProv(state.sp),
    `${ctx.path}: fork landing continuation in ${ctx.fn.name} ${reason}`,
  );
}

function checkSpAtExit(ctx: AnalysisContext, state: AbstractState, reason: string): void {
  if (ctx.mode !== AnalysisMode.Restored || ctx.stackPointerGlobal < 0) return;
  assert.equal(
    state.sp,
    PROV_OFFSET_ZERO,
    `${ctx.path}: fork landing continuation in ${ctx.fn.name} ${reason}`,
  );
}

function handleCallOrMem(ctx: AnalysisContext, index: number, state: AbstractState): boolean {
  const instr = ctx.fn.instrs[index]!;
  if (instr.kind === InstrKind.Call || instr.kind === InstrKind.ReturnCall) {
    const sig = ctx.model.types[ctx.model.funcTypes[instr.index!]!]!;
    const args = popMany(state, sig.params.length);
    checkNoPostStack(ctx, args, "passes a post-snapshot stack address to a callee");
    if (instr.kind === InstrKind.ReturnCall) {
      checkSpAtExit(ctx, state, "calls a function with an unnormalized __stack_pointer");
    } else if (index !== ctx.site) {
      checkSpNormalized(ctx, state, "calls a function with an unnormalized __stack_pointer");
    }
    if (instr.kind === InstrKind.Call) pushSafeMany(state, sig.results.length);
    return true;
  }
  if (instr.kind === InstrKind.CallIndirect || instr.kind === InstrKind.ReturnCallIndirect) {
    const sig = ctx.model.types[instr.index!]!;
    const args = popMany(state, sig.params.length + 1);
    checkNoPostStack(ctx, args, "passes a post-snapshot stack address to an indirect callee");
    if (instr.kind === InstrKind.ReturnCallIndirect) {
      checkSpAtExit(ctx, state, "calls an indirect function with an unnormalized __stack_pointer");
    } else {
      checkSpNormalized(ctx, state, "calls an indirect function with an unnormalized __stack_pointer");
    }
    if (instr.kind === InstrKind.CallIndirect) pushSafeMany(state, sig.results.length);
    return true;
  }
  if (instr.kind === InstrKind.MemLoad) {
    const args = popMany(state, instr.pops ?? 1);
    checkNoPostStack(ctx, args, "reads linear memory through a post-snapshot stack address");
    pushSafeMany(state, instr.pushes ?? 1);
    return true;
  }
  if (instr.kind === InstrKind.MemStore) {
    const args = popMany(state, instr.pops ?? 2);
    if (ctx.mode === AnalysisMode.Restored) {
      checkNoPostStack(ctx, args, "writes linear memory using a post-snapshot stack address");
    }
    return true;
  }
  if (instr.kind === InstrKind.MemCopy) {
    const args = popMany(state, instr.pops ?? 3);
    checkNoPostStack(ctx, args, "copies linear memory using a post-snapshot stack address");
    return true;
  }
  return false;
}

function applyNonControlEffect(ctx: AnalysisContext, index: number, state: AbstractState): void {
  const instr = ctx.fn.instrs[index]!;
  if (handleCallOrMem(ctx, index, state)) return;
  if (instr.kind === InstrKind.LocalGet) {
    pushValue(
      state,
      state.locals[instr.index!] ?? PROV_SAFE,
      state.localConsts[instr.index!],
    );
    return;
  }
  if (instr.kind === InstrKind.LocalSet) {
    const value = popValue(state);
    state.locals[instr.index!] = value.prov;
    state.localConsts[instr.index!] = value.constVal;
    return;
  }
  if (instr.kind === InstrKind.LocalTee) {
    const value = popValue(state);
    state.locals[instr.index!] = value.prov;
    state.localConsts[instr.index!] = value.constVal;
    pushValue(state, value.prov, value.constVal);
    return;
  }
  if (instr.kind === InstrKind.GlobalGet) {
    if (instr.index === ctx.stackPointerGlobal) {
      checkSpNormalized(ctx, state, "reads an unnormalized __stack_pointer");
      pushValue(state, state.sp);
      return;
    }
    pushValue(state, PROV_SAFE);
    return;
  }
  if (instr.kind === InstrKind.GlobalSet) {
    handleGlobalSet(ctx, index, state);
    return;
  }
  if (instr.kind === InstrKind.I32Const) {
    pushValue(state, PROV_SAFE, instr.constValue);
    return;
  }
  if (instr.kind === InstrKind.I32Add || instr.kind === InstrKind.I32Sub) {
    const rhs = popValue(state);
    const lhs = popValue(state);
    pushValue(state, evalStackArithmetic(ctx, instr.kind === InstrKind.I32Sub, lhs, rhs));
    return;
  }
  if (instr.kind === InstrKind.Select) {
    popValue(state);
    const val2 = popValue(state).prov;
    const val1 = popValue(state).prov;
    pushValue(state, joinProv(val1, val2));
    return;
  }
  if (instr.kind === InstrKind.Drop) {
    popValue(state);
    return;
  }
  if (instr.kind === InstrKind.Other) {
    const operands = popMany(state, instr.pops ?? 0);
    const tainted = operands.includes(PROV_POST_STACK);
    for (let idx = 0; idx < (instr.pushes ?? 0); idx++) {
      pushValue(state, tainted ? PROV_POST_STACK : PROV_SAFE);
    }
  }
}

function mergeFiltered(
  states: (AbstractState | undefined)[],
  target: number,
  incoming: AbstractState,
  queue: number[],
  inQueue: Uint8Array,
  allowed?: ReadonlySet<number>,
): void {
  if (allowed && !allowed.has(target)) return;
  mergeIntoState(states, target, incoming, queue, inQueue);
}

function recordTryEntryInState(ctx: AnalysisContext, index: number, state: AbstractState): void {
  const slot = ctx.tryIndexByStart.get(index);
  if (slot === undefined) return;
  state.tryEntrySp[slot] = isOffsetProv(state.sp) ? state.sp : PROV_DYN_PRE;
}

function propagateControlSuccessors(
  ctx: AnalysisContext,
  index: number,
  state: AbstractState,
  states: (AbstractState | undefined)[],
  queue: number[],
  inQueue: Uint8Array,
  allowed?: ReadonlySet<number>,
): void {
  const instr = ctx.fn.instrs[index]!;
  if (
    instr.kind === InstrKind.Block ||
    instr.kind === InstrKind.Loop ||
    instr.kind === InstrKind.If ||
    instr.kind === InstrKind.TryTable
  ) {
    const frame = ctx.cfg.blockFrames.get(index)!;
    if (instr.kind === InstrKind.If) popValue(state);
    if (instr.kind === InstrKind.TryTable) recordTryEntryInState(ctx, index, state);
    ctx.frameEntryHeight.set(frame, Math.max(0, state.stack.length - frame.paramCount));
    for (const next of ctx.cfg.normalSucc[index]!) {
      mergeFiltered(states, next, state, queue, inQueue, allowed);
    }
    return;
  }
  if (instr.kind === InstrKind.Else) {
    const frame = ctx.cfg.elseFrames.get(index)!;
    const nextState = branchStateForFrame(state, frame, ctx.frameEntryHeight);
    const exitTarget = frame.endIdx + 1;
    if (exitTarget < ctx.fn.instrs.length) {
      mergeFiltered(states, exitTarget, nextState, queue, inQueue, allowed);
    }
    return;
  }
  if (instr.kind === InstrKind.Br || instr.kind === InstrKind.BrTable) {
    if (instr.kind === InstrKind.BrTable) popValue(state);
    for (const frame of ctx.cfg.branchTargets.get(index)!) {
      const targetState = branchStateForFrame(state, frame, ctx.frameEntryHeight);
      mergeFiltered(states, frame.branchTarget, targetState, queue, inQueue, allowed);
    }
    return;
  }
  if (instr.kind === InstrKind.BrIf) {
    popValue(state);
    const frame = ctx.cfg.branchTargets.get(index)![0]!;
    const targetState = branchStateForFrame(state, frame, ctx.frameEntryHeight);
    mergeFiltered(states, frame.branchTarget, targetState, queue, inQueue, allowed);
    mergeFiltered(states, index + 1, state, queue, inQueue, allowed);
    return;
  }
  if (instr.kind === InstrKind.Throw || instr.kind === InstrKind.ThrowRef) {
    if (instr.kind === InstrKind.Throw) {
      const sig = ctx.model.types[ctx.model.tagTypes[instr.index!]!]!;
      popMany(state, sig.params.length);
    } else {
      popValue(state);
    }
    return;
  }
  if (instr.kind === InstrKind.Return) {
    checkSpAtExit(ctx, state, "returns with an unnormalized __stack_pointer");
    return;
  }
  if (instr.kind === InstrKind.Unreachable) return;
  if (instr.kind === InstrKind.End && index === ctx.fn.instrs.length - 1) {
    checkSpAtExit(ctx, state, "returns with an unnormalized __stack_pointer");
    return;
  }
  for (const next of ctx.cfg.normalSucc[index]!) {
    mergeFiltered(states, next, state, queue, inQueue, allowed);
  }
}

function propagateExceptionEdges(
  ctx: AnalysisContext,
  index: number,
  preState: AbstractState,
  states: (AbstractState | undefined)[],
  queue: number[],
  inQueue: Uint8Array,
  allowed?: ReadonlySet<number>,
): void {
  const srcInstr = ctx.fn.instrs[index]!;
  for (const edge of ctx.cfg.excEdgesFrom[index]!) {
    const excState = exceptionStateForEdge(ctx, srcInstr, preState, edge);
    mergeFiltered(states, edge.to, excState, queue, inQueue, allowed);
  }
}

function runAbstractWorklist(
  ctx: AnalysisContext,
  seedNode: number,
  seedState: AbstractState,
  stopAtNode?: number,
): (AbstractState | undefined)[] {
  const count = ctx.fn.instrs.length;
  const states: (AbstractState | undefined)[] = new Array(count);
  const inQueue = new Uint8Array(count);
  const queue: number[] = [];
  mergeIntoState(states, seedNode, seedState, queue, inQueue);

  for (let head = 0; head < queue.length; head++) {
    const index = queue[head]!;
    inQueue[index] = 0;
    if (index === stopAtNode) continue;
    const preState = states[index]!;
    propagateExceptionEdges(ctx, index, preState, states, queue, inQueue);
    const postState = cloneState(preState);
    applyNonControlEffect(ctx, index, postState);
    propagateControlSuccessors(ctx, index, postState, states, queue, inQueue);
  }
  return states;
}

function didPopSnapshotFrame(
  ctx: AnalysisContext,
  index: number,
  postState: AbstractState,
): boolean {
  const instr = ctx.fn.instrs[index]!;
  if (instr.kind !== InstrKind.GlobalSet || instr.index !== ctx.stackPointerGlobal) return false;
  return isOffsetProv(postState.sp) && offsetFromProv(postState.sp) > ctx.snapOffset;
}

function stepChildNode(
  ctxChild: AnalysisContext,
  index: number,
  preState: AbstractState,
  childStates: (AbstractState | undefined)[],
  childQueue: number[],
  childInQueue: Uint8Array,
  catchStates: (AbstractState | undefined)[],
  catchQueue: number[],
  catchInQueue: Uint8Array,
  canReachSite: ReadonlySet<number>,
  stopOnFramePop: boolean,
): void {
  propagateExceptionEdges(ctxChild, index, preState, childStates, childQueue, childInQueue);
  propagateExceptionEdges(
    ctxChild,
    index,
    preState,
    catchStates,
    catchQueue,
    catchInQueue,
    canReachSite,
  );
  const postState = cloneState(preState);
  applyNonControlEffect(ctxChild, index, postState);
  if (stopOnFramePop && didPopSnapshotFrame(ctxChild, index, postState)) return;
  propagateControlSuccessors(ctxChild, index, postState, childStates, childQueue, childInQueue);
}

function stepCatchNode(
  ctxCatch: AnalysisContext,
  index: number,
  preState: AbstractState,
  childStates: (AbstractState | undefined)[],
  childQueue: number[],
  childInQueue: Uint8Array,
  catchStates: (AbstractState | undefined)[],
  catchQueue: number[],
  catchInQueue: Uint8Array,
  canReachSite: ReadonlySet<number>,
): void {
  propagateExceptionEdges(ctxCatch, index, preState, childStates, childQueue, childInQueue);
  propagateExceptionEdges(
    ctxCatch,
    index,
    preState,
    catchStates,
    catchQueue,
    catchInQueue,
    canReachSite,
  );
  const postState = cloneState(preState);
  applyNonControlEffect(ctxCatch, index, postState);
  propagateControlSuccessors(
    ctxCatch,
    index,
    postState,
    catchStates,
    catchQueue,
    catchInQueue,
    canReachSite,
  );
}

function taintBelowSnapshot(state: AbstractState, snapOffset: number): void {
  for (let index = 0; index < state.locals.length; index++) {
    const prov = state.locals[index]!;
    if (isOffsetProv(prov) && offsetFromProv(prov) < snapOffset) {
      state.locals[index] = PROV_POST_STACK;
      state.localConsts[index] = undefined;
    }
  }
  for (let index = 0; index < state.stack.length; index++) {
    const prov = state.stack[index]!;
    if (isOffsetProv(prov) && offsetFromProv(prov) < snapOffset) {
      state.stack[index] = PROV_POST_STACK;
      state.consts[index] = undefined;
    }
  }
}

function runChildAndCatchWorklist(
  ctxChild: AnalysisContext,
  ctxCatch: AnalysisContext,
  beginSite: number,
  preStateAtBegin: AbstractState,
  canReachSite: ReadonlySet<number>,
  stopOnFramePop: boolean,
): AbstractState | undefined {
  const count = ctxChild.fn.instrs.length;
  const childStates: (AbstractState | undefined)[] = new Array(count);
  const childInQueue = new Uint8Array(count);
  const childQueue: number[] = [];
  const catchStates: (AbstractState | undefined)[] = new Array(count);
  const catchInQueue = new Uint8Array(count);
  const catchQueue: number[] = [];

  const postBegin = cloneState(preStateAtBegin);
  applyNonControlEffect(ctxChild, beginSite, postBegin);
  taintBelowSnapshot(postBegin, ctxChild.snapOffset);
  for (const next of ctxChild.cfg.normalSucc[beginSite]!) {
    mergeIntoState(childStates, next, postBegin, childQueue, childInQueue);
  }

  let childHead = 0;
  let catchHead = 0;
  while (childHead < childQueue.length || catchHead < catchQueue.length) {
    if (childHead < childQueue.length) {
      const index = childQueue[childHead++]!;
      childInQueue[index] = 0;
      stepChildNode(
        ctxChild,
        index,
        childStates[index]!,
        childStates,
        childQueue,
        childInQueue,
        catchStates,
        catchQueue,
        catchInQueue,
        canReachSite,
        stopOnFramePop,
      );
      continue;
    }
    const index = catchQueue[catchHead++]!;
    catchInQueue[index] = 0;
    if (index === ctxCatch.site || index === beginSite) continue;
    stepCatchNode(
      ctxCatch,
      index,
      catchStates[index]!,
      childStates,
      childQueue,
      childInQueue,
      catchStates,
      catchQueue,
      catchInQueue,
      canReachSite,
    );
  }
  return catchStates[ctxCatch.site];
}

interface PreSnapshotResult {
  readonly beginSite: number;
  readonly snapOffset: number;
  readonly preStateAtBegin: AbstractState;
  readonly preFrameOffsets: Set<number>;
  readonly frameEntryHeight: Map<ControlFrame, number>;
}

function buildTryIndexMap(fn: DecodedFunction): Map<number, number> {
  const map = new Map<number, number>();
  for (let index = 0; index < fn.instrs.length; index++) {
    if (fn.instrs[index]!.kind === InstrKind.TryTable) map.set(index, map.size);
  }
  return map;
}

function computePreSnapshot(
  path: string,
  fn: DecodedFunction,
  cfg: FunctionCfg,
  model: ModuleModel,
  stackPointerGlobal: number,
  tryIndexByStart: ReadonlyMap<number, number>,
  beginSite: number,
): PreSnapshotResult | undefined {
  const frameEntryHeight = new Map<ControlFrame, number>();
  const preFrameOffsets = new Set<number>([0]);
  const entryState: AbstractState = {
    locals: new Array<number>(fn.localCount).fill(PROV_SAFE),
    localConsts: new Array<number | undefined>(fn.localCount).fill(undefined),
    stack: [],
    consts: [],
    tryEntrySp: new Array<number>(tryIndexByStart.size).fill(PROV_BOTTOM),
    sp: PROV_OFFSET_ZERO,
    restoreTargetOffset: undefined,
  };
  const ctxPre: AnalysisContext = {
    path,
    fn,
    cfg,
    model,
    stackPointerGlobal,
    site: beginSite,
    mode: AnalysisMode.Pre,
    snapOffset: 0,
    expectedOffset: 0,
    preFrameOffsets,
    tryIndexByStart,
    frameEntryHeight,
  };
  const statesPre = runAbstractWorklist(ctxPre, 0, entryState, beginSite);
  const preStateAtBegin = statesPre[beginSite];
  if (!preStateAtBegin) return undefined;
  assert.ok(
    isOffsetProv(preStateAtBegin.sp),
    `${path}: fork snapshot in ${fn.name} does not have a deterministic pre-snapshot __stack_pointer`,
  );
  return {
    beginSite,
    snapOffset: offsetFromProv(preStateAtBegin.sp),
    preStateAtBegin,
    preFrameOffsets,
    frameEntryHeight,
  };
}

function verifyBeginToRestorePair(
  path: string,
  fn: DecodedFunction,
  cfg: FunctionCfg,
  model: ModuleModel,
  stackPointerGlobal: number,
  tryIndexByStart: ReadonlyMap<number, number>,
  site: number,
  beginInfo: PreSnapshotResult,
  beginIsSite: boolean,
  siteOwnOffset: number | undefined,
  canReachSite: ReadonlySet<number>,
): boolean {
  const { beginSite, snapOffset, preStateAtBegin, preFrameOffsets, frameEntryHeight } = beginInfo;
  if (beginSite !== site && beginIsSite && siteOwnOffset !== undefined && siteOwnOffset < snapOffset) {
    return false;
  }
  const ctxChild: AnalysisContext = {
    path,
    fn,
    cfg,
    model,
    stackPointerGlobal,
    site,
    mode: AnalysisMode.Child,
    snapOffset,
    expectedOffset: snapOffset,
    preFrameOffsets,
    tryIndexByStart,
    frameEntryHeight,
  };
  const ctxCatch: AnalysisContext = {
    ...ctxChild,
    mode: AnalysisMode.Catch,
  };
  const stopOnFramePop = beginSite !== site && beginIsSite && siteOwnOffset !== undefined;
  const landingState = runChildAndCatchWorklist(
    ctxChild,
    ctxCatch,
    beginSite,
    preStateAtBegin,
    canReachSite,
    stopOnFramePop,
  );
  if (!landingState) return false;

  const expectedOffset =
    beginSite !== site && siteOwnOffset !== undefined ? siteOwnOffset : snapOffset;
  assert.ok(
    expectedOffset >= snapOffset,
    `${path}: fork landing site in ${fn.name} expects a deeper frame than snapshot`,
  );
  const isTailLanding = fn.instrs[site]!.kind === InstrKind.ReturnCall;
  const landingTargetOffset = isTailLanding ? 0 : expectedOffset;
  const restoredSeed = cloneState(landingState);
  restoredSeed.restoreTargetOffset = undefined;
  if (stackPointerGlobal >= 0) {
    const matchesTarget =
      isOffsetProv(restoredSeed.sp) && offsetFromProv(restoredSeed.sp) === landingTargetOffset;
    if (!matchesTarget) {
      restoredSeed.sp = PROV_POST_STACK;
      restoredSeed.restoreTargetOffset = landingTargetOffset;
    }
  }
  const ctxRestored: AnalysisContext = {
    ...ctxCatch,
    mode: AnalysisMode.Restored,
    expectedOffset,
  };
  runAbstractWorklist(ctxRestored, site, restoredSeed);
  return true;
}

function beginCallSites(fn: DecodedFunction, mayCallForkBegin: ReadonlySet<number>): number[] {
  const sites: number[] = [];
  for (let index = 0; index < fn.instrs.length; index++) {
    const instr = fn.instrs[index]!;
    if (instr.kind === InstrKind.Call && mayCallForkBegin.has(instr.index!)) {
      sites.push(index);
    }
  }
  return sites;
}

function isEhLandingConnected(
  cfg: FunctionCfg,
  entryReachable: ReadonlySet<number>,
  sites: readonly number[],
): boolean {
  if (sites.length === 0 || cfg.excEdges.length === 0) return false;
  const siteSet = new Set(sites);
  return sites.every((site) => {
    if (!entryReachable.has(site)) return false;
    const otherSites = new Set(siteSet);
    otherSites.delete(site);
    const canReach = reachableNodes(cfg.normalPreds, [site], otherSites);
    return cfg.excEdges.some(
      (edge) => entryReachable.has(edge.from) && canReach.has(edge.to),
    );
  });
}

function verifyEhLandingFunction(
  path: string,
  fn: DecodedFunction,
  cfg: FunctionCfg,
  model: ModuleModel,
  sites: readonly number[],
  mayCallForkBegin: ReadonlySet<number>,
  stackPointerGlobal: number,
): void {
  const beginSites = beginCallSites(fn, mayCallForkBegin);
  assert.ok(
    beginSites.length > 0,
    `${path}: fork landing function ${fn.name} has no reachable fork_begin snapshot site`,
  );
  const tryIndexByStart = buildTryIndexMap(fn);
  const preByBegin = new Map<number, PreSnapshotResult>();
  for (const beginSite of beginSites) {
    const info = computePreSnapshot(
      path,
      fn,
      cfg,
      model,
      stackPointerGlobal,
      tryIndexByStart,
      beginSite,
    );
    if (info) preByBegin.set(beginSite, info);
  }
  const siteSet = new Set(sites);
  for (const site of sites) {
    const otherSites = new Set(siteSet);
    otherSites.delete(site);
    const canReachSite = reachableNodes(cfg.normalPreds, [site], otherSites);
    const siteOwnOffset = preByBegin.get(site)?.snapOffset;
    let landedCount = 0;
    for (const beginInfo of preByBegin.values()) {
      if (
        verifyBeginToRestorePair(
          path,
          fn,
          cfg,
          model,
          stackPointerGlobal,
          tryIndexByStart,
          site,
          beginInfo,
          siteSet.has(beginInfo.beginSite),
          siteOwnOffset,
          canReachSite,
        )
      ) {
        landedCount++;
      }
    }
    assert.ok(
      landedCount > 0,
      `${path}: fork landing site in ${fn.name} has no reachable catch-to-landing execution path`,
    );
  }
}

function callsTargetSet(fn: DecodedFunction, targets: ReadonlySet<number>): boolean {
  for (const instr of fn.instrs) {
    if (
      (instr.kind === InstrKind.Call || instr.kind === InstrKind.ReturnCall) &&
      targets.has(instr.index!)
    ) {
      return true;
    }
  }
  return false;
}

function computeInitialMayCallForkBegin(
  functions: readonly DecodedFunction[],
  forkBeginIndex: number,
  forkRestoreIndex: number,
): Set<number> {
  const callsRestore = new Set<number>([forkRestoreIndex]);
  let restoreChanged = true;
  while (restoreChanged) {
    restoreChanged = false;
    for (const fn of functions) {
      if (callsRestore.has(fn.funcIndex)) continue;
      if (callsTargetSet(fn, callsRestore)) {
        callsRestore.add(fn.funcIndex);
        restoreChanged = true;
      }
    }
  }
  const mayBegin = new Set<number>([forkBeginIndex]);
  let beginChanged = true;
  while (beginChanged) {
    beginChanged = false;
    for (const fn of functions) {
      if (mayBegin.has(fn.funcIndex) || callsRestore.has(fn.funcIndex)) continue;
      if (callsTargetSet(fn, mayBegin)) {
        mayBegin.add(fn.funcIndex);
        beginChanged = true;
      }
    }
  }
  return mayBegin;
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
  readonly mayCallForkBegin: Set<number>;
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
      allSites,
      state.mayCallForkBegin,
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
  if (callsTargetSet(fn, state.mayCallForkBegin)) {
    state.mayCallForkBegin.add(fn.funcIndex);
  }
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
  assert.ok(
    !addressTaken.has(model.forkBeginIndex) &&
      !exportedFuncs.has(model.forkBeginIndex) &&
      startFunc !== model.forkBeginIndex,
    `${path}: runtime_proc.fork_begin must not be exported, address-taken, or the start function`,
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
    mayCallForkBegin: computeInitialMayCallForkBegin(
      model.functions,
      model.forkBeginIndex,
      forkRestoreIndex,
    ),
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
  if (mode === ForkProfileMode.None) {
    const imported = WebAssembly.Module.imports(module)
      .filter((entry) => entry.module === WasmImportModule.RuntimeProc)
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
