import type { Readiness, Resource, Stream } from "../core/descriptors.js";
import { controlLoad } from "../proc/control.js";
import { directoryControls } from "../proc/directory.js";
import {
  abortSignalAborted,
  atomicsAdd,
  atomicsCompareExchange,
  atomicsLoad,
  atomicsWait,
  atomicsWaitAsync,
  Int32ArrayConstructor,
  isInstance,
  listenAbort,
  MapConstructor,
  mapDelete,
  mapForEach,
  mapGet,
  mapSet,
  mapSize,
  objectFreeze,
  PromiseConstructor,
  reflectGet,
  scheduleTimeout,
  typedArrayBuffer,
  typedArrayByteOffset,
  typedArrayLength,
  unlistenAbort,
  WeakMapConstructor,
  weakMapGet,
  weakMapSet,
} from "../proc/intrinsics.ts";
import { signalPending } from "../proc/signals.js";
import {
  assertTerminalWaitAllowed,
  terminalTurnActive,
  terminalWaitAllowed,
  withTerminalPolicy,
} from "../proc/terminal-turn.js";
import { ProcessError, ProcessErrno } from "../proc/types.js";
import {
  workerProcessDirectoryId,
  workerProcessState,
  type WorkerProcessTransport,
} from "../proc/worker-client.js";
import {
  activeControl,
  alive,
  BOUND,
  context,
  controlTurn,
  done,
  error,
  findProcess,
  FREE,
  GROUPS,
  H,
  live,
  MEMBERS,
  mode,
  modeWord,
  ok,
  parseContext,
  parseIdentity,
  PENDING,
  PREPARING,
  REMOVED,
  RETIRED,
  RUNNING,
  Session,
  settledAttempt,
  syncNotification,
  TERMINAL_SESSION_LIMITS,
  type CaptureReceipt,
  type ContextRecord,
  type ControlAttempt,
  type ControlFrame,
  type FlushAttempt,
  type InputFlushBinding,
  type ProcessState,
} from "./terminal/state.js";
import {
  groupBrand,
  leaseBrand,
  memberBrand,
  planBrand,
  type TerminalAdmittedMember,
  type TerminalAttachment,
  type TerminalAuthority,
  type TerminalControlOptions,
  type TerminalControlReceipt,
  type TerminalControlResult,
  type TerminalControlState,
  type TerminalControlTurn,
  type TerminalControls,
  type TerminalContext,
  type TerminalFailure,
  type TerminalGeometrySnapshot,
  type TerminalGeometrySubscription,
  type TerminalGroup,
  type TerminalGroupStatus,
  type TerminalIdentity,
  type TerminalLease,
  type TerminalMember,
  type TerminalMemberPlan,
  type TerminalMemberStatus,
  type TerminalMemberUpdate,
  type TerminalMode,
  type TerminalPlannedMember,
  type TerminalPolicy,
  type TerminalReason,
  type TerminalResult,
  type TerminalSelection,
  type TerminalSnapshot,
  type TerminalTarget,
} from "./terminal/types.js";

export {
  createTerminalSession,
  terminalInputSection,
  terminalStopCapture,
  TERMINAL_SESSION_LIMITS,
  type InputCut,
  type InputFlushBinding,
} from "./terminal/state.js";
export type {
  TerminalAdmittedMember,
  TerminalAttachment,
  TerminalAuthority,
  TerminalChange,
  TerminalContext,
  TerminalControlOptions,
  TerminalControlReceipt,
  TerminalControlResult,
  TerminalControlState,
  TerminalControlTurn,
  TerminalControls,
  TerminalDisplay,
  TerminalFailure,
  TerminalGeometry,
  TerminalGeometrySnapshot,
  TerminalGeometrySubscription,
  TerminalGroup,
  TerminalGroupStatus,
  TerminalIdentity,
  TerminalLease,
  TerminalMember,
  TerminalMemberPlan,
  TerminalMemberStatus,
  TerminalMemberUpdate,
  TerminalMode,
  TerminalPlannedMember,
  TerminalPolicy,
  TerminalReason,
  TerminalResult,
  TerminalSelection,
  TerminalSnapshot,
  TerminalTarget,
  TerminalTurn,
} from "./terminal/types.js";

const controlKey = Symbol("terminal controls");
const timedWaitAsync = atomicsWaitAsync as
  | ((
      a: Int32Array,
      i: number,
      v: number,
      ms: number,
    ) => {
      async: boolean;
      value: string | Promise<string>;
    })
  | undefined;

type ConfirmationCheck = () => "PROCESS_GONE" | "CLOSED" | undefined;

interface ControlRequest {
  previous?: ControlRequest;
  next?: ControlRequest;
  done: boolean;
  executing: boolean;
  receipt: TerminalControlReceipt;
  execute(): Promise<void>;
}
const inputFlushes = new WeakMapConstructor<TerminalPolicy, InputFlushBinding>();
export function registerTerminalInputFlush(policy: TerminalPolicy, binding: InputFlushBinding) {
  weakMapSet(inputFlushes, policy, binding);
}

class Group implements TerminalGroup {
  readonly [groupBrand] = true;
  readonly local = () => {};
  constructor(
    readonly owner: Authority,
    readonly row: number,
    readonly generation: number,
    readonly controlFrame?: ControlFrame,
  ) {}
}
class Member implements TerminalMember {
  readonly [memberBrand] = true;
  readonly local = () => {};
  constructor(
    readonly owner: Authority,
    readonly row: number,
    readonly generation: number,
    readonly controlFrame?: ControlFrame,
  ) {}
}
class Plan implements TerminalMemberPlan {
  readonly [planBrand] = true;
  readonly local = () => {};
  constructor(
    readonly owner: Authority,
    readonly row: number,
    readonly generation: number,
    readonly controlFrame?: ControlFrame,
  ) {}
}
class Lease implements TerminalLease {
  readonly [leaseBrand] = true;
  readonly local = () => {};
  constructor(
    readonly owner: Authority,
    readonly group: Group,
    readonly generation: number,
    readonly controlFrame?: ControlFrame,
  ) {}
}

export function claimTerminalAuthority(options: {
  readonly identity: TerminalIdentity;
  readonly process: WorkerProcessTransport;
  readonly checkActive: () => void;
  readonly policy: TerminalPolicy;
}): TerminalResult<TerminalAuthority> {
  const { identity: input, process, checkActive, policy } = options;
  const identity = parseIdentity(input);
  checkActive();
  if (
    workerProcessDirectoryId(process) !== identity.directoryId ||
    process.slot !== identity.rootSlot ||
    process.pid !== identity.rootPid
  )
    return error("DENIED");
  const session = new Session(identity);
  const state = workerProcessState(process);
  return session.transact(state, () => {
    checkActive();
    if (atomicsCompareExchange(session.words, H.claimed, 0, 1) !== 0) return error("DENIED");
    return ok(new Authority(session, state, checkActive, policy));
  });
}
class Authority implements TerminalAuthority {
  private readonly generations = new MapConstructor<number, number>();
  private first?: ControlRequest;
  private last?: ControlRequest;
  private pumping = false;
  readonly #captureReceipt: CaptureReceipt = (phase) => new ControlReceipt(this, phase);
  readonly local = () => {};
  constructor(
    readonly session: Session,
    private readonly state: ProcessState,
    private readonly checkActive: () => void,
    private readonly policy: TerminalPolicy,
  ) {}
  control<T>(
    work: (turn: TerminalControlTurn) => TerminalResult<T>,
    options: TerminalControlOptions = {},
  ): Promise<TerminalControlResult<T>> {
    assertTerminalWaitAllowed();
    return this.submit(options, (request) =>
      this.executeControl(work, options.signal, request, (result) => result),
    );
  }
  flushInput(options: TerminalControlOptions = {}): Promise<TerminalControlResult<void>> {
    assertTerminalWaitAllowed();
    const binding = weakMapGet(inputFlushes, this.policy);
    return this.submit(options, (request) => this.executeFlush(binding, options.signal, request));
  }
  prepare<T>(
    work: (turn: TerminalControlTurn) => TerminalResult<void>,
    options: TerminalControlOptions,
    finish: (result: TerminalResult<void>, receipt: TerminalControlReceipt) => T,
    check: () => TerminalFailure | undefined,
  ): Promise<TerminalControlResult<T>> {
    return this.submit(options, (request) =>
      this.executeControl(
        work,
        options.signal,
        request,
        (result, receipt) => ok(finish(result, receipt)),
        check,
      ),
    );
  }
  matches(process: WorkerProcessTransport): boolean {
    const state = workerProcessState(process);
    return (
      workerProcessDirectoryId(process) === this.session.identity.directoryId &&
      state.pid === this.session.identity.rootPid &&
      state.slot === this.session.identity.rootSlot
    );
  }
  private submit<U>(
    options: TerminalControlOptions,
    run: (request: ControlRequest) => Promise<TerminalResult<U>>,
  ): Promise<TerminalControlResult<U>> {
    return new PromiseConstructor((resolve, reject) => {
      if (terminalTurnActive()) {
        reject(new ProcessError(ProcessErrno.NOTSUP, "recursive terminal control wait"));
        return;
      }
      const signal = options.signal;
      const settle = (result: TerminalResult<U> | undefined, cause?: unknown) => {
        if (request.done) return;
        request.done = true;
        this.unlink(request);
        atomicsAdd(this.session.words, H.pageWaiting, -1);
        if (signal) unlistenAbort(signal, cancel);
        this.session.notify();
        try {
          syncNotification(options.settled?.(request.receipt), "terminal settlement");
        } catch (notificationError) {
          reject(notificationError);
          return;
        }
        if (result) resolve(controlResponse(result, request.receipt));
        else reject(cause);
      };
      const cancel = () => {
        if (!request.executing && request.receipt.phase !== "committed") settle(error("CANCELED"));
        this.session.notify();
      };
      const request: ControlRequest = {
        done: false,
        executing: false,
        receipt: new ControlReceipt(this, "not-entered"),
        execute: async () => {
          try {
            const result = await run(request);
            settle(result);
          } catch (cause) {
            settle(undefined, cause);
          }
        },
      };
      request.previous = this.last;
      if (this.last) this.last.next = request;
      else this.first = request;
      this.last = request;
      atomicsAdd(this.session.words, H.pageWaiting, 1);
      if (signal) listenAbort(signal, cancel);
      if (signal && abortSignalAborted(signal)) cancel();
      this.session.notify();
      if (!this.pumping) void this.pump();
    });
  }
  private unlink(request: ControlRequest): void {
    if (request.previous) request.previous.next = request.next;
    else this.first = request.next;
    if (request.next) request.next.previous = request.previous;
    else this.last = request.previous;
    request.previous = undefined;
    request.next = undefined;
  }
  private async pump(): Promise<void> {
    this.pumping = true;
    try {
      while (this.first) await this.first.execute();
    } finally {
      this.pumping = false;
    }
  }
  private async executeControl<T, U>(
    work: (turn: TerminalControlTurn) => TerminalResult<T>,
    signal: AbortSignal | undefined,
    request: ControlRequest,
    finish: (result: TerminalResult<T>, receipt: TerminalControlReceipt) => TerminalResult<U>,
    check?: () => TerminalFailure | undefined,
  ): Promise<TerminalResult<U>> {
    const onReceipt = (receipt: TerminalControlReceipt) => {
      request.receipt = receipt;
    };
    for (;;) {
      const seen = atomicsLoad(this.session.commonWake, 0);
      if (request.done) return error("CANCELED");
      this.checkActive();
      request.executing = true;
      let result: ControlAttempt<T>;
      try {
        result = this.session.control(
          this.state,
          work,
          signal,
          check,
          this.#captureReceipt,
          onReceipt,
        );
      } finally {
        request.executing = false;
      }
      if (result.kind === "done") {
        await awaitTerminalSignals(this.session.flushSignals());
        return finish(result.result, request.receipt);
      }
      const waiting = atomicsWaitAsync(this.session.commonWake, 0, seen);
      if (waiting.async) await waiting.value;
    }
  }
  private async executeFlush(
    binding: InputFlushBinding | undefined,
    signal: AbortSignal | undefined,
    request: ControlRequest,
  ): Promise<TerminalResult<void>> {
    if (!binding) return error("INVALID");
    const onReceipt = (receipt: TerminalControlReceipt) => {
      request.receipt = receipt;
    };
    for (;;) {
      const seen = atomicsLoad(this.session.commonWake, 0);
      const observed = binding.observe(); // before acquisition: a foreign unlock wakes it
      if (request.done) return error("CANCELED");
      this.checkActive();
      request.executing = true;
      let attempt: FlushAttempt;
      try {
        attempt = this.session.flush(this.state, binding, signal, this.#captureReceipt, onReceipt);
      } finally {
        request.executing = false;
      }
      if (attempt.kind === "done") return attempt.result;
      if (attempt.kind === "input-busy") {
        const woke = await observed.wait({ signal });
        if (woke.kind === "error") return woke;
        continue;
      }
      const waiting = atomicsWaitAsync(this.session.commonWake, 0, seen);
      if (waiting.async) await waiting.value;
    }
  }
  private run<T>(operation: () => TerminalResult<T>): TerminalResult<T> {
    this.checkActive();
    return this.session.transact(this.state, () => {
      this.checkActive();
      return operation();
    });
  }
  private confirm(check: ConfirmationCheck): TerminalResult<void> {
    let failure: ReturnType<ConfirmationCheck>;
    try {
      this.checkActive();
      failure = this.session.closed() || !this.session.rootLive() ? "CLOSED" : check();
      if (failure === undefined) return ok(undefined);
    } catch (cause) {
      this.session.close();
      throw cause;
    }
    if (failure === "PROCESS_GONE" && !this.session.closed() && this.session.rootLive())
      return error(failure);
    this.session.close();
    return error("CLOSED");
  }
  private group(value: TerminalGroup): Group | undefined {
    if (
      !isInstance(value, Group) ||
      value.owner !== this ||
      value.controlFrame?.state === "aborted"
    )
      return undefined;
    return this.session.get(value.row) === value.generation ? value : undefined;
  }
  private activeGroup(value: TerminalGroup): Group | undefined {
    const group = this.group(value);
    return group && this.session.get(group.row + 1) !== RETIRED ? group : undefined;
  }
  private member(value: TerminalMember): Member | undefined {
    if (
      !isInstance(value, Member) ||
      value.owner !== this ||
      value.controlFrame?.state === "aborted"
    )
      return undefined;
    return this.session.get(value.row) === value.generation ? value : undefined;
  }
  private plan(value: TerminalMemberPlan): Plan | undefined {
    if (!isInstance(value, Plan) || value.owner !== this || value.controlFrame?.state === "aborted")
      return undefined;
    return this.session.get(value.row) === value.generation ? value : undefined;
  }
  private lease(value: TerminalLease): Lease | undefined {
    if (
      !isInstance(value, Lease) ||
      value.owner !== this ||
      value.controlFrame?.state === "aborted"
    )
      return undefined;
    if (
      !this.activeGroup(value.group) ||
      this.session.get(H.selected) !== (value.group.row - GROUPS) / 16 + 1
    )
      return undefined;
    return this.session.get(H.selection) === value.generation ? value : undefined;
  }
  private reserveGeneration(index: number): TerminalResult<number> {
    let previous = this.session.get(index);
    const reserved = mapGet(this.generations, index);
    if (reserved !== undefined && reserved > previous) previous = reserved;
    if (previous >= TERMINAL_SESSION_LIMITS.maximumGeneration) {
      this.session.close();
      return error("EXHAUSTED");
    }
    mapSet(this.generations, index, previous + 1);
    return ok(previous + 1);
  }
  private allocate(start: number, count: number): TerminalResult<number> {
    for (let slot = 0; slot < count; slot++) {
      const row = start + slot * 16,
        state = this.session.get(row + 1);
      if (state !== FREE && state !== RETIRED) continue;
      const next = this.reserveGeneration(row);
      if (next.kind === "error") return next;
      return ok(row);
    }
    return error("CAPACITY");
  }
  createGroup(options: { readonly initialMode: TerminalMode }): TerminalResult<TerminalGroup> {
    const { initialMode } = options;
    return this.run(() => {
      if (initialMode !== "raw" && initialMode !== "cooked") return error("INVALID");
      const allocated = this.allocate(GROUPS, TERMINAL_SESSION_LIMITS.groups);
      if (allocated.kind === "error") return allocated;
      const row = allocated.value,
        generation = mapGet(this.generations, row)!;
      this.session.put(row, generation);
      this.session.put(row + 1, PREPARING);
      this.session.put(row + 2, modeWord(initialMode));
      this.session.put(row + 3, 0);
      return ok(new Group(this, row, generation, activeControl));
    });
  }
  planMember(options: {
    readonly group: TerminalGroup;
    readonly parent: TerminalMember;
  }): TerminalResult<TerminalPlannedMember> {
    const { group, parent } = options;
    return this.run(() => this.planInGroup({ group, parent }));
  }
  private planInGroup(options: {
    readonly group: TerminalGroup;
    readonly parent: TerminalMember;
  }): TerminalResult<TerminalPlannedMember> {
    const group = this.activeGroup(options.group),
      parent = this.member(options.parent),
      s = this.session;
    if (!group || !parent || s.get(parent.row + 1) !== BOUND) return error("STALE");
    if (!alive(s.identity, s.get(parent.row + 4), s.get(parent.row + 5)))
      return error("PROCESS_GONE");
    const allocation = this.allocate(MEMBERS, TERMINAL_SESSION_LIMITS.memberships);
    if (allocation.kind === "error") return allocation;
    const row = allocation.value,
      generation = mapGet(this.generations, row)!;
    s.put(row, generation);
    s.put(row + 1, PENDING);
    s.put(row + 2, (group.row - GROUPS) / 16);
    s.put(row + 3, group.generation);
    s.put(row + 4, -1);
    s.put(row + 5, 0);
    s.put(row + 6, s.get(parent.row + 4));
    s.put(row + 7, s.get(parent.row + 5));
    return ok({
      member: new Plan(this, row, generation, activeControl),
      context: context(s.identity, (row - MEMBERS) / 16, generation),
    });
  }
  bindMember(options: {
    readonly planned: TerminalMemberPlan;
    readonly pid: number;
  }): TerminalResult<TerminalAdmittedMember> {
    const { planned, pid } = options;
    const state = findProcess(this.session.identity, pid);
    return this.run(() => this.bind(planned, state));
  }
  private bind(
    value: TerminalMemberPlan,
    state: ProcessState | undefined,
  ): TerminalResult<TerminalAdmittedMember> {
    const plan = this.plan(value),
      s = this.session;
    if (!plan || s.get(plan.row + 1) === REMOVED) return error("CANCELED");
    if (!state || !alive(s.identity, state.slot, state.pid)) return error("PROCESS_GONE");
    if (s.get(plan.row + 1) === BOUND)
      return s.get(plan.row + 5) === state.pid ? ok(this.admitted(plan.row)) : error("INVALID");
    if (
      !this.authorized(state) ||
      state.parentPid !== s.get(plan.row + 7) ||
      !alive(s.identity, s.get(plan.row + 6), state.parentPid)
    )
      return error("DENIED");
    const group = this.rowGroup(plan.row);
    if (!group) return error("STALE");
    if (this.existingMember(group, state.pid) !== undefined) return error("INVALID");
    const changed = this.membershipChange(group, () => {
      if (!alive(s.identity, state.slot, state.pid)) return "PROCESS_GONE";
      if (!this.authorized(state)) return "CLOSED";
      if (!alive(s.identity, s.get(plan.row + 6), state.parentPid)) return "PROCESS_GONE";
      return undefined;
    });
    if (changed.kind === "error") return changed;
    s.put(plan.row + 4, state.slot);
    s.put(plan.row + 5, state.pid);
    s.put(plan.row + 1, BOUND);
    s.signalSelected();
    return ok(this.admitted(plan.row));
  }
  private rowGroup(row: number): Group | undefined {
    const s = this.session,
      groupRow = GROUPS + s.get(row + 2) * 16;
    const group = new Group(this, groupRow, s.get(row + 3));
    return this.activeGroup(group);
  }
  private authorized(state: ProcessState): boolean {
    return (
      state.rootPid === this.session.identity.rootPid &&
      directoryControls(
        this.session.identity.directory,
        () => controlLoad(state.controlParent),
        this.session.identity.rootPid,
      )
    );
  }
  admitExisting(options: {
    readonly group: TerminalGroup;
    readonly pid: number;
  }): TerminalResult<TerminalAdmittedMember> {
    const { group, pid } = options;
    const state = findProcess(this.session.identity, pid);
    return this.run(() => this.admit(group, state));
  }
  private admit(
    value: TerminalGroup,
    state: ProcessState | undefined,
  ): TerminalResult<TerminalAdmittedMember> {
    const group = this.activeGroup(value),
      s = this.session;
    if (!group) return error("STALE");
    if (!state || !alive(s.identity, state.slot, state.pid)) return error("PROCESS_GONE");
    if (state.pid !== s.identity.rootPid && !this.authorized(state)) return error("DENIED");
    const duplicate = this.existingMember(group, state.pid);
    if (duplicate !== undefined) return ok(this.admitted(duplicate));
    const allocation = this.allocate(MEMBERS, TERMINAL_SESSION_LIMITS.memberships);
    if (allocation.kind === "error") return allocation;
    const changed = this.membershipChange(group, () => {
      if (!alive(s.identity, state.slot, state.pid)) return "PROCESS_GONE";
      if (state.pid !== s.identity.rootPid && !this.authorized(state)) return "CLOSED";
      return undefined;
    });
    if (changed.kind === "error") return changed;
    const row = allocation.value;
    s.put(row, mapGet(this.generations, row)!);
    s.put(row + 1, BOUND);
    s.put(row + 2, (group.row - GROUPS) / 16);
    s.put(row + 3, group.generation);
    s.put(row + 4, state.slot);
    s.put(row + 5, state.pid);
    return ok(this.admitted(row));
  }
  private existingMember(group: Group, pid: number): number | undefined {
    for (let slot = 0; slot < TERMINAL_SESSION_LIMITS.memberships; slot++) {
      const row = MEMBERS + slot * 16;
      if (
        this.session.get(row + 1) === BOUND &&
        this.session.get(row + 5) === pid &&
        this.session.get(row + 2) === (group.row - GROUPS) / 16 &&
        this.session.get(row + 3) === group.generation
      )
        return row;
    }
    return undefined;
  }
  private currentLease(group: Group): TerminalLease | null {
    if (this.session.get(H.selected) !== (group.row - GROUPS) / 16 + 1) return null;
    const generation = this.session.get(H.selection);
    const provisional =
      generation !== atomicsLoad(this.session.words, H.selection) ? activeControl : undefined;
    return new Lease(this, group, generation, provisional);
  }
  private admitted(row: number): TerminalAdmittedMember {
    const group = this.rowGroup(row)!;
    const provisional =
      this.session.get(row) !== atomicsLoad(this.session.words, row) ||
      this.session.get(row + 1) !== atomicsLoad(this.session.words, row + 1)
        ? activeControl
        : undefined;
    return {
      member: new Member(this, row, this.session.get(row), provisional),
      context: context(this.session.identity, (row - MEMBERS) / 16, this.session.get(row)),
      lease: this.currentLease(group),
    };
  }
  private membershipChange(
    group: Group,
    check: ConfirmationCheck = () => undefined,
  ): TerminalResult<void> {
    const s = this.session,
      roster = s.next(group.row + 3);
    if (roster.kind === "error") return roster;
    const selection =
      this.currentLease(group) === null ? ok(null) : this.reserveGeneration(H.selection);
    if (selection.kind === "error") return selection;
    if (selection.value !== null) {
      const changed = s.transition(this.policy, {
        kind: "membership",
        previous: s.selection()!,
        next: selection.value as TerminalSelection,
      });
      if (changed.kind === "error") return changed;
    }
    const confirmed = this.confirm(check);
    if (confirmed.kind === "error") return confirmed;
    s.put(group.row + 3, roster.value);
    if (selection.value !== null) s.put(H.selection, selection.value);
    return ok(undefined);
  }
  cancelPlan(value: TerminalMemberPlan): TerminalResult<void> {
    return this.run(() => {
      const plan = this.plan(value);
      if (!plan) return error("STALE");
      if (this.session.get(plan.row + 1) === BOUND) return error("DENIED");
      this.session.put(plan.row + 1, REMOVED);
      return ok(undefined);
    });
  }
  removeMember(value: TerminalMember): TerminalResult<TerminalMemberUpdate> {
    return this.run(() => {
      const member = this.member(value);
      if (!member) return error("STALE");
      const group = this.rowGroup(member.row);
      if (!group) return error("STALE");
      if (this.session.get(member.row + 1) === REMOVED)
        return ok({ lease: this.currentLease(group) });
      const changed = this.membershipChange(group);
      if (changed.kind === "error") return changed;
      this.session.put(member.row + 1, REMOVED);
      return ok({ lease: this.currentLease(group) });
    });
  }
  private membersLive(group: Group): boolean {
    for (let slot = 0; slot < TERMINAL_SESSION_LIMITS.memberships; slot++) {
      const row = MEMBERS + slot * 16;
      if (
        this.session.get(row + 1) !== BOUND ||
        this.session.get(row + 2) !== (group.row - GROUPS) / 16
      )
        continue;
      if (!alive(this.session.identity, this.session.get(row + 4), this.session.get(row + 5)))
        return false;
    }
    return true;
  }
  acquire(options: {
    readonly group: TerminalGroup;
    readonly expected: null;
  }): TerminalResult<TerminalLease> {
    const { group } = options;
    return this.run(() => {
      if (this.session.get(H.selected) !== 0) return error("STALE");
      return this.select(group);
    });
  }
  transfer(options: {
    readonly from: TerminalLease;
    readonly to: TerminalGroup;
  }): TerminalResult<TerminalLease> {
    const { from, to } = options;
    return this.run(() => {
      if (!this.lease(from)) return error("STALE");
      return this.select(to);
    });
  }
  private select(value: TerminalGroup): TerminalResult<Lease> {
    const group = this.activeGroup(value),
      s = this.session;
    if (!group) return error("STALE");
    if (!this.membersLive(group)) return error("PROCESS_GONE");
    const next = this.reserveGeneration(H.selection),
      revision = s.next(H.modeRevision);
    if (next.kind === "error") return next;
    if (revision.kind === "error") return revision;
    const changed = s.transition(this.policy, {
      kind: "selection",
      previous: s.selection(),
      next: next.value as TerminalSelection,
    });
    if (changed.kind === "error") return changed;
    const confirmed = this.confirm(() => (this.membersLive(group) ? undefined : "PROCESS_GONE"));
    if (confirmed.kind === "error") return confirmed;
    this.saveMode();
    s.put(group.row + 1, RUNNING);
    s.put(H.selected, (group.row - GROUPS) / 16 + 1);
    s.put(H.selection, next.value);
    s.put(H.mode, s.get(group.row + 2));
    s.put(H.modeRevision, revision.value);
    s.signalSelected();
    return ok(new Lease(this, group, next.value, activeControl));
  }
  private saveMode(): void {
    const selected = this.session.get(H.selected) - 1;
    if (selected >= 0) this.session.put(GROUPS + selected * 16 + 2, this.session.get(H.mode));
  }
  startBackground(value: TerminalGroup): TerminalResult<void> {
    return this.run(() => {
      const group = this.activeGroup(value);
      if (!group) return error("STALE");
      if (this.currentLease(group)) return error("DENIED");
      if (!this.membersLive(group)) return error("PROCESS_GONE");
      this.session.put(group.row + 1, RUNNING);
      return ok(undefined);
    });
  }
  release(options: {
    readonly lease: TerminalLease;
    readonly restore: TerminalGroup | null;
  }): TerminalResult<TerminalLease | null> {
    const { lease, restore } = options;
    return this.run(() => {
      if (!this.lease(lease)) return error("STALE");
      if (restore !== null) return this.select(restore);
      const next = this.reserveGeneration(H.selection);
      if (next.kind === "error") return next;
      const changed = this.session.transition(this.policy, {
        kind: "selection",
        previous: this.session.selection(),
        next: null,
      });
      if (changed.kind === "error") return changed;
      const confirmed = this.confirm(() => undefined);
      if (confirmed.kind === "error") return confirmed;
      this.saveMode();
      this.session.put(H.selected, 0);
      this.session.put(H.selection, next.value);
      return ok(null);
    });
  }
  retireGroup(options: {
    readonly group: TerminalGroup;
    readonly reason: TerminalReason;
  }): TerminalResult<void> {
    const { group } = options;
    return this.run(() => this.retire(group));
  }
  private retire(value: TerminalGroup): TerminalResult<void> {
    const group = this.group(value),
      s = this.session;
    if (!group) return error("STALE");
    if (this.currentLease(group)) return error("DENIED");
    s.put(group.row + 1, RETIRED);
    for (let slot = 0; slot < TERMINAL_SESSION_LIMITS.memberships; slot++) {
      const row = MEMBERS + slot * 16;
      if (s.get(row + 2) === (group.row - GROUPS) / 16 && s.get(row + 3) === group.generation)
        s.put(row + 1, REMOVED);
    }
    return ok(undefined);
  }
}

export function attachTerminal(options: {
  readonly context: unknown;
  readonly process: WorkerProcessTransport;
  readonly checkActive: () => void;
  readonly policy: TerminalPolicy;
}): TerminalAttachment {
  const parsed = parseContext(options.context),
    identity = parsed.identity;
  if (workerProcessDirectoryId(options.process) !== identity.directoryId)
    throw new ProcessError(ProcessErrno.NOTSUP, "terminal belongs to another process directory");
  const state = workerProcessState(options.process);
  if (!live(state)) throw new ProcessError(ProcessErrno.SRCH, "terminal process has exited");
  if (state.rootPid !== identity.rootPid)
    throw new ProcessError(ProcessErrno.NOTSUP, "terminal belongs to another root");
  return new Attachment(new Session(identity), parsed, state, options.checkActive, options.policy);
}

async function waitForChange(session: Session, seen: number): Promise<void> {
  if (!timedWaitAsync) {
    await new PromiseConstructor<void>((resolve) => scheduleTimeout(resolve, 10));
    return;
  }
  const waiting = timedWaitAsync(session.wake, 0, seen, 10);
  if (waiting.async) await waiting.value;
}
function errno(failure: TerminalFailure): number {
  if (failure === "AGAIN" || failure === "CAPACITY") return -ProcessErrno.AGAIN;
  return -ProcessErrno.BADF;
}
function byteCapacity(chunks: readonly Uint8Array[]): number {
  let total = 0;
  for (let i = 0; i < chunks.length; i++) total += typedArrayLength(chunks[i]!);
  return total;
}

class Attachment implements TerminalAttachment {
  readonly identity: TerminalIdentity;
  readonly endpoints = new MapConstructor<Endpoint, true>();
  readonly cursors = new MapConstructor<GeometryCursor, true>();
  private disposed = false;
  constructor(
    readonly session: Session,
    readonly context: ContextRecord,
    readonly state: ProcessState,
    readonly checkActive: () => void,
    readonly policy: TerminalPolicy,
  ) {
    this.identity = session.identity;
  }
  check(state = this.state): TerminalFailure | undefined {
    this.checkActive();
    if (this.disposed) return "CANCELED";
    if (!alive(this.session.identity, state.slot, state.pid)) return "PROCESS_GONE";
    if (!this.session.rootLive()) {
      this.session.close();
      return "PROCESS_GONE";
    }
    if (this.session.closed()) return "CLOSED";
    return undefined;
  }
  run<T>(state: ProcessState, callback: () => TerminalResult<T>): TerminalResult<T> {
    return settledAttempt(this.attempt(state, callback));
  }
  attempt<T>(state: ProcessState, callback: () => TerminalResult<T>): ControlAttempt<T> {
    const denied = this.check(state);
    if (denied) return done(error(denied));
    return this.session.attempt(state, () => {
      const failure = this.check(state);
      return failure ? error(failure) : callback();
    });
  }
  private startup(): TerminalResult<void> {
    const failure = this.check();
    if (failure) return error(failure);
    if (this.context.memberSlot < 0) return ok(undefined);
    const s = this.session,
      row = MEMBERS + this.context.memberSlot * 16;
    if (s.get(row) !== this.context.memberGeneration || s.get(row + 1) === REMOVED)
      return error("CANCELED");
    if (s.get(row + 1) === PENDING) {
      if (s.get(row + 7) !== this.state.parentPid) return error("DENIED");
      return error("AGAIN");
    }
    if (s.get(row + 4) !== this.state.slot || s.get(row + 5) !== this.state.pid)
      return error("DENIED");
    const group = GROUPS + s.get(row + 2) * 16;
    if (s.get(group) !== s.get(row + 3) || s.get(group + 1) === RETIRED) return error("CANCELED");
    return s.get(group + 1) === RUNNING ? ok(undefined) : error("AGAIN");
  }
  ready(): TerminalResult<void> {
    for (;;) {
      const seen = this.session.get(H.wake);
      const denied = this.check();
      if (denied) return error(denied);
      const result = this.session.transact(this.state, () => this.startup());
      if (result.kind !== "error" || result.code !== "AGAIN") return result;
      assertTerminalWaitAllowed();
      atomicsWait(this.session.wake, 0, seen, 10);
    }
  }
  selected(state: ProcessState): boolean {
    if (this.context.memberSlot >= 0 && state.pid === this.state.pid) {
      const row = MEMBERS + this.context.memberSlot * 16;
      return this.matches(row, state) && this.session.get(row) === this.context.memberGeneration;
    }
    for (let slot = 0; slot < TERMINAL_SESSION_LIMITS.memberships; slot++)
      if (this.matches(MEMBERS + slot * 16, state)) return true;
    return false;
  }
  private matches(row: number, state: ProcessState): boolean {
    const s = this.session,
      group = s.get(H.selected) - 1;
    if (group < 0 || s.get(row + 1) !== BOUND || s.get(row + 2) !== group) return false;
    return (
      s.get(row + 3) === s.get(GROUPS + group * 16) &&
      s.get(row + 4) === state.slot &&
      s.get(row + 5) === state.pid
    );
  }
  resolve(target: TerminalTarget): Stream {
    return this.endpoint(target, this.state);
  }
  endpoint(target: TerminalTarget, state: ProcessState): Endpoint {
    if (target !== 0 && target !== 1 && target !== 2)
      throw new TypeError("invalid terminal target");
    if (this.disposed) throw new ProcessError(ProcessErrno.BADF, "terminal attachment disposed");
    if (mapSize(this.endpoints) >= TERMINAL_SESSION_LIMITS.wrappersPerAttachment)
      throw new ProcessError(ProcessErrno.AGAIN, "terminal wrapper capacity exceeded");
    const endpoint = new Endpoint(this, target, state);
    mapSet(this.endpoints, endpoint, true);
    return endpoint;
  }
  inherit(): TerminalContext {
    return context(this.session.identity);
  }
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    mapForEach(this.endpoints, (_present, endpoint) => endpoint.close());
    mapForEach(this.cursors, (_present, cursor) => cursor.dispose());
    this.session.notify();
  }
}
class Endpoint implements Stream {
  readonly kind = "terminal";
  readonly [controlKey]: Controls;
  private closed = false;
  constructor(
    readonly attachment: Attachment,
    readonly target: TerminalTarget,
    readonly state: ProcessState,
  ) {
    this[controlKey] = new Controls(this);
  }
  get notification(): Int32Array {
    return this.attachment.session.wake;
  }
  check(): TerminalFailure | undefined {
    this.attachment.checkActive();
    return this.closed ? "CANCELED" : this.attachment.check(this.state);
  }
  run<T>(callback: () => TerminalResult<T>): TerminalResult<T> {
    const denied = this.check();
    if (denied) return error(denied);
    return this.attachment.run(this.state, callback);
  }
  /** Waits out acquisition contention in worker realms; the callback runs once, under the gate.
   * Each expiry re-evaluates liveness and signals, whose publishers do not notify `wake`. */
  waiting<T>(callback: () => TerminalResult<T>): TerminalResult<T> {
    for (;;) {
      const seen = this.attachment.session.get(H.wake);
      const denied = this.check();
      if (denied) return error(denied);
      const attempt = this.attachment.attempt(this.state, callback);
      if (attempt.kind === "done") return attempt.result;
      if (!terminalWaitAllowed()) return error("AGAIN");
      // The handler's own signal was taken before dispatch; a new one ends the wait unconsumed.
      if (signalPending(this.state.signals)) return error("CANCELED");
      atomicsWait(this.attachment.session.wake, 0, seen, 10);
    }
  }
  tryRead(chunks: readonly Uint8Array[]): number {
    const denied = this.check();
    if (denied === "CLOSED") return 0;
    if (denied) return errno(denied);
    if (!byteCapacity(chunks)) return 0;
    const result = this.run(() => this.readInput(chunks));
    if (result.kind === "ok") return result.value;
    return result.code === "CLOSED" ? 0 : errno(result.code);
  }
  private readInput(chunks: readonly Uint8Array[]): TerminalResult<number> {
    const a = this.attachment;
    if (!a.selected(this.state)) return error("AGAIN");
    const count = a.session.turn((turn) => {
      if (!a.policy.inputReadiness(turn).readable) return -ProcessErrno.AGAIN;
      return a.policy.tryRead(turn, chunks);
    });
    if (!a.session.rootLive()) a.session.close();
    if (count >= 0) a.session.notify();
    return a.session.closed() ? error("CLOSED") : ok(count);
  }
  read(chunks: readonly Uint8Array[]): number {
    for (;;) {
      const seen = this.attachment.session.get(H.wake);
      if (signalPending(this.state.signals)) return -27;
      const result = this.tryRead(chunks);
      if (result !== -ProcessErrno.AGAIN) return result;
      assertTerminalWaitAllowed();
      atomicsWait(this.attachment.session.wake, 0, seen, 10);
    }
  }
  tryWrite(chunks: readonly Uint8Array[]): number {
    const denied = this.check();
    if (denied) return errno(denied);
    if (!byteCapacity(chunks)) return 0;
    if (this.target === 0) return -ProcessErrno.BADF;
    const target = this.target;
    let count: number;
    try {
      count = withTerminalPolicy(() => this.attachment.policy.tryWrite(target, chunks));
    } catch (cause) {
      this.attachment.session.close();
      throw cause;
    }
    this.attachment.session.notify();
    return this.check() ? -ProcessErrno.BADF : count;
  }
  write(chunks: readonly Uint8Array[]): number {
    for (;;) {
      const seen = this.attachment.session.get(H.wake);
      if (signalPending(this.state.signals)) return -27;
      const result = this.tryWrite(chunks);
      if (result !== -ProcessErrno.AGAIN) return result;
      assertTerminalWaitAllowed();
      atomicsWait(this.attachment.session.wake, 0, seen, 10);
    }
  }
  readiness(): Readiness {
    const denied = this.check();
    if (denied)
      return { readable: denied === "CLOSED", writable: false, hangup: denied === "CLOSED" };
    const result = this.run(() => {
      if (!this.attachment.selected(this.state)) return ok({ readable: false, nbytes: 0 });
      return ok(
        this.attachment.session.turn((turn) => this.attachment.policy.inputReadiness(turn)),
      );
    });
    const input =
      result.kind === "ok" ? result.value : { readable: result.code === "CLOSED", nbytes: 0 };
    return { ...input, writable: this.outputReady(), hangup: this.attachment.session.closed() };
  }
  private outputReady(): boolean {
    if (this.target === 0) return false;
    const target = this.target;
    try {
      return withTerminalPolicy(() => this.attachment.policy.outputReadiness(target).writable);
    } catch (cause) {
      this.attachment.session.close();
      throw cause;
    }
  }
  forProcess(pid: number): Stream {
    const denied = this.check();
    if (denied) throw new ProcessError(ProcessErrno.BADF, "terminal view is not active");
    const state = findProcess(this.attachment.session.identity, pid);
    if (!state || !live(state))
      throw new ProcessError(ProcessErrno.SRCH, "terminal child is not live");
    return this.attachment.endpoint(this.target, state);
  }
  registerWake(wake: Int32Array): (() => void) | undefined {
    const denied = this.check();
    if (denied) return;
    const common = this.attachment.session.commonWake;
    if (
      typedArrayBuffer(common) !== typedArrayBuffer(wake) ||
      typedArrayByteOffset(common) !== typedArrayByteOffset(wake) ||
      typedArrayLength(wake) !== 1
    )
      return;
    return () => {};
  }
  revoke(): void {
    this.close();
  }
  close(): void {
    if (this.closed) return;
    this.closed = true;
    mapDelete(this.attachment.endpoints, this);
    mapForEach(this.attachment.cursors, (_present, cursor) => {
      if (cursor.endpoint === this) cursor.dispose();
    });
    this.attachment.session.notify();
  }
}
class Controls implements TerminalControls {
  constructor(private readonly endpoint: Endpoint) {}
  snapshot(): TerminalResult<TerminalSnapshot> {
    return this.endpoint.waiting(() => ok(this.endpoint.attachment.session.snapshot()));
  }
  setMode(options: {
    readonly expected: TerminalSelection | null;
    readonly mode: TerminalMode;
  }): TerminalResult<void> {
    const { expected, mode } = options;
    return this.endpoint.waiting(() => this.set({ expected, mode }));
  }
  private set(options: {
    readonly expected: TerminalSelection | null;
    readonly mode: TerminalMode;
  }): TerminalResult<void> {
    const a = this.endpoint.attachment,
      s = a.session;
    if (!a.selected(this.endpoint.state)) return error("DENIED");
    if (options.mode !== "raw" && options.mode !== "cooked") return error("INVALID");
    if (s.selection() !== options.expected) return error("STALE");
    if (mode(s.get(H.mode)) === options.mode) return ok(undefined);
    const next = s.next(H.modeRevision);
    if (next.kind === "error") return next;
    const changed = s.transition(a.policy, {
      kind: "mode",
      previous: mode(s.get(H.mode)),
      next: options.mode,
    });
    if (changed.kind === "error") return changed;
    try {
      const failure = this.endpoint.check();
      if (failure) {
        s.close();
        return error(failure);
      }
    } catch (cause) {
      s.close();
      throw cause;
    }
    s.put(H.mode, modeWord(options.mode));
    s.put(H.modeRevision, next.value);
    return ok(undefined);
  }
  subscribeGeometry(): TerminalResult<TerminalGeometrySubscription> {
    const denied = this.endpoint.check();
    if (denied) return error(denied);
    const a = this.endpoint.attachment;
    if (mapSize(a.cursors) >= TERMINAL_SESSION_LIMITS.geometrySubscriptionsPerAttachment)
      return error("CAPACITY");
    const cursor = new GeometryCursor(this.endpoint);
    mapSet(a.cursors, cursor, true);
    return ok(cursor);
  }
}
class GeometryCursor implements TerminalGeometrySubscription {
  private revision = 0;
  private disposed = false;
  private waiting = false;
  constructor(readonly endpoint: Endpoint) {}
  poll(): TerminalResult<TerminalGeometrySnapshot | null> {
    if (this.disposed) return error("CANCELED");
    return this.endpoint.run(() => {
      const geometry = this.endpoint.attachment.session.geometry();
      if (geometry.revision === this.revision) return ok(null);
      if (activeControl?.state === "executing")
        controlTurn(activeControl).publish(() => {
          this.revision = geometry.revision;
        });
      else this.revision = geometry.revision;
      return ok(geometry);
    });
  }
  async wait(): Promise<TerminalResult<TerminalGeometrySnapshot>> {
    if (this.waiting) return error("AGAIN");
    this.waiting = true;
    try {
      return await this.waitForGeometry();
    } finally {
      this.waiting = false;
    }
  }
  private async waitForGeometry(): Promise<TerminalResult<TerminalGeometrySnapshot>> {
    const s = this.endpoint.attachment.session;
    for (;;) {
      const seen = s.get(H.wake),
        result = this.poll();
      if (result.kind === "error" && result.code !== "AGAIN") return result;
      if (result.kind === "ok" && result.value !== null) return ok(result.value);
      await waitForChange(s, seen);
    }
  }
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    mapDelete(this.endpoint.attachment.cursors, this);
    this.endpoint.attachment.session.notify();
  }
}
export function terminalControls(resource: Resource | undefined): TerminalControls | undefined {
  if (!resource || resource.kind !== "terminal") return;
  const controls = reflectGet(resource, controlKey);
  return isInstance(controls, Controls) ? controls : undefined;
}

/** Broker integration: finish runs after gate release in the same continuation. */
export function prepareTerminalDescendant<T>(options: {
  terminal: TerminalAuthority;
  root: WorkerProcessTransport;
  signal: AbortSignal;
  work(turn: TerminalControlTurn): TerminalResult<void>;
  finish(result: TerminalResult<void>, receipt: TerminalControlReceipt): T;
  settled(receipt: TerminalControlReceipt): undefined;
  check(): TerminalFailure | undefined;
}): Promise<TerminalControlResult<T>> {
  if (!isInstance(options.terminal, Authority) || !options.terminal.matches(options.root))
    throw new ProcessError(
      ProcessErrno.NOTSUP,
      "terminal preparation must borrow its exact root authority",
    );
  return options.terminal.prepare(
    options.work,
    { signal: options.signal, settled: options.settled },
    options.finish,
    options.check,
  );
}

async function awaitTerminalSignals(pending: Promise<void> | undefined): Promise<void> {
  if (!pending) return;
  try {
    await pending;
  } catch {
    /* Owner faults are reported through the process broker, not terminal control. */
  }
}

function controlResponse<T>(
  result: TerminalResult<T>,
  receipt: TerminalControlReceipt,
): TerminalControlResult<T> {
  if (result.kind === "ok") {
    const response = { __proto__: null, kind: "ok" as const, value: result.value, receipt };
    return response;
  }
  const response = { __proto__: null, kind: "error" as const, code: result.code, receipt };
  return response;
}
class ControlReceipt implements TerminalControlReceipt {
  readonly state: TerminalControlState | null;
  private readonly words?: Int32Array;
  constructor(
    private readonly authority: Authority,
    readonly phase: TerminalControlReceipt["phase"],
  ) {
    if (phase === "not-entered") {
      this.state = null;
      return;
    }
    const session = authority.session;
    const words = new Int32ArrayConstructor(TERMINAL_SESSION_LIMITS.controlBytes / 4);
    for (let index = 0; index < typedArrayLength(words); index++)
      words[index] = atomicsLoad(session.words, index);
    this.words = words;
    this.state = this.captureState();
  }
  private captureState(): TerminalControlState {
    const words = this.words!;
    if (words[H.closed] !== 0 || !this.authority.session.rootLive())
      return objectFreeze({
        kind: "closed" as const,
        code: words[H.closed] !== 0 ? "CLOSED" : "PROCESS_GONE",
      });
    const snapshot: TerminalSnapshot = objectFreeze({
      mode: mode(words[H.mode]!),
      modeRevision: words[H.modeRevision]!,
      geometry: objectFreeze({
        columns: words[H.columns]!,
        rows: words[H.rows]!,
        revision: words[H.geometry]!,
      }),
      selection: words[H.selected] === 0 ? null : (words[H.selection] as TerminalSelection),
    });
    const slot = words[H.selected]! - 1;
    if (slot < 0) return objectFreeze({ kind: "open" as const, snapshot, selection: null });
    const row = GROUPS + slot * 16;
    const group = new Group(this.authority, row, words[row]!);
    const lease = new Lease(this.authority, group, words[H.selection]!);
    const rootMember = this.rootMember(slot);
    return objectFreeze({
      kind: "open" as const,
      snapshot,
      selection: objectFreeze({ group, lease, rootMember }),
    });
  }
  private rootMember(group: number): TerminalMember | null {
    const words = this.words!;
    for (let slot = 0; slot < TERMINAL_SESSION_LIMITS.memberships; slot++) {
      const row = MEMBERS + slot * 16;
      if (
        words[row + 1] === BOUND &&
        words[row + 2] === group &&
        words[row + 5] === this.authority.session.identity.rootPid
      )
        return new Member(this.authority, row, words[row]!);
    }
    return null;
  }
  group(handle: TerminalGroup): TerminalGroupStatus {
    if (!this.words) return "unknown";
    if (this.state?.kind === "closed") return "stale";
    if (
      !isInstance(handle, Group) ||
      handle.owner !== this.authority ||
      handle.controlFrame?.state === "aborted" ||
      this.words[handle.row] !== handle.generation
    )
      return "stale";
    return this.words[handle.row + 1] === RETIRED ? "retired" : "active";
  }
  member(handle: TerminalMember | TerminalMemberPlan): TerminalMemberStatus {
    if (!this.words) return "unknown";
    if (this.state?.kind === "closed") return "stale";
    if (
      (!isInstance(handle, Member) && !isInstance(handle, Plan)) ||
      handle.owner !== this.authority ||
      handle.controlFrame?.state === "aborted" ||
      this.words[handle.row] !== handle.generation
    )
      return "stale";
    const state = this.words[handle.row + 1];
    if (state === BOUND) return "bound";
    return state === PENDING ? "pending" : "removed";
  }
  lease(handle: TerminalLease): boolean | "unknown" {
    if (!this.words) return "unknown";
    if (this.state?.kind === "closed") return false;
    return (
      isInstance(handle, Lease) &&
      handle.owner === this.authority &&
      handle.controlFrame?.state !== "aborted" &&
      this.group(handle.group) === "active" &&
      this.words[H.selected] === (handle.group.row - GROUPS) / 16 + 1 &&
      this.words[H.selection] === handle.generation
    );
  }
}

/** Initial completion marker, with no shared-state reconciliation before acquisition. */
export function terminalPreparationReceipt(
  terminal: TerminalAuthority,
  root: WorkerProcessTransport,
): TerminalControlReceipt {
  if (!isInstance(terminal, Authority) || !terminal.matches(root))
    throw new ProcessError(
      ProcessErrno.NOTSUP,
      "terminal preparation must borrow its exact root authority",
    );
  return new ControlReceipt(terminal, "not-entered");
}
