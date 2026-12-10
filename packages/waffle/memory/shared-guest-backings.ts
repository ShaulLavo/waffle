// The lifecycle of each shared guest backing: the one shared Wasm memory a multi-Worker guest
// maps, the alias each of its Workers holds, the call continuations that may capture its
// buffers, the safety fence before the service stops, and retirement to collection. The page
// ledger charges the backing as one holder; this module decides when that charge may retire.

import type { ProcessExit } from "../proc/types.js";
import { PAGE_BYTES, type Holder } from "./charges.js";
import { pages } from "./platform.js";
import { AliasAdmission, AliasPhase, ContinuationPhase } from "./shared-guest-phases.js";
import {
  ChargeState,
  backingOwner,
  sameBackingOwner,
  type BackingContinuation,
  type BackingRetirement,
  type BackingOwner,
  type SharedGuestAlias,
  type SharedGuestAliasRole,
  type SharedGuestBacking,
  type SharedGuestCallKey,
  type SharedGuestFence,
  SharedGuestFenceOrderError,
  type SharedGuestMemoryPlan,
  type SharedGuestMemoryShape,
  type SharedGuestSafetyReceipt,
  type SharedGuestSnapshot,
  type SharedGuestStop,
  type SharedGuestStopReceipt,
} from "./shared-guest.js";

/** The alias key of the one service Worker; thread and image aliases are keyed by tid. */
const SERVICE_ALIAS = "service";

/** What a shared guest backing needs from the page ledger that charges it. */
export interface BackingLedger {
  isOpen(runtime: symbol): boolean;
  /** Charges the backing as the runtime's guest memory, then constructs it natively. */
  construct(
    runtime: symbol,
    shape: SharedGuestMemoryShape,
    plan: SharedGuestMemoryPlan,
  ): WebAssembly.Memory;
  holderOf(value: object): Holder | undefined;
  registerReceipt(holder: Holder, target: object): void;
}
/** A process plan's claim on an alias. Its fields are read only as the checks need them. */
type AliasClaim = Readonly<{
  pid: number;
  guest: Readonly<{ alias: SharedGuestAlias; owner: BackingOwner }>;
}>;
/** The admission ticket a launched alias reports its Worker's stop to. */
interface AliasTicket {
  stopped(): void;
  failed(errors: readonly unknown[]): void;
}
interface SharedGuestRecord {
  readonly id: symbol;
  readonly runtime: symbol;
  readonly owner: BackingOwner;
  readonly plan: SharedGuestMemoryPlan;
  readonly holder: Holder;
  readonly aliases: Map<number | typeof SERVICE_ALIAS, SharedGuestAliasRecord>;
  readonly calls: Map<string, SharedGuestContinuationRecord>;
  readonly sequences: Map<number, number>;
  readonly buffers: WeakSet<SharedArrayBuffer>;
  memory: WebAssembly.Memory | undefined;
  phase: SharedGuestSnapshot["phase"];
  fence: SharedGuestSnapshot["fence"];
  safety: Promise<SharedGuestSafetyReceipt> | undefined;
}
export interface SharedGuestAliasRecord {
  readonly backing: SharedGuestRecord;
  readonly role: SharedGuestAliasRole;
  phase: AliasPhase;
  admission: AliasAdmission;
  ticket: AliasTicket | undefined;
  physicalStop: boolean;
  exposure: "local" | "escaped";
  stop: Promise<SharedGuestStopReceipt> | undefined;
}
interface SharedGuestContinuationRecord {
  phase: ContinuationPhase;
  readonly retained: Map<symbol, SharedArrayBuffer>;
  settlement: Promise<void> | undefined;
}
export class SharedGuestBackings {
  private readonly sharedGuests = new Map<symbol, SharedGuestRecord>();
  private readonly aliases = new WeakMap<SharedGuestAlias, SharedGuestAliasRecord>();
  constructor(private readonly ledger: BackingLedger) {}

  create(
    runtime: symbol,
    input: SharedGuestMemoryPlan & Readonly<{ owner: BackingOwner }>,
  ): SharedGuestBacking {
    if (!this.ledger.isOpen(runtime)) throw new Error("Reservation runtime is disposed");
    const owner = backingOwner(input.owner);
    const plan = Object.freeze({
      initialPages: pages(input.initialPages),
      actualMaximumPages: pages(input.actualMaximumPages),
      sourceMaximumPages: pages(input.sourceMaximumPages),
    });
    if (
      plan.initialPages > plan.actualMaximumPages ||
      plan.actualMaximumPages > plan.sourceMaximumPages
    )
      throw new RangeError("Incompatible shared guest memory limits");
    for (const existing of this.sharedGuests.values())
      if (existing.runtime === runtime && sameBackingOwner(existing.owner, owner))
        throw new Error("Shared guest process incarnation already owns a backing");
    const shape: SharedGuestMemoryShape = { kind: "shared-guest", ...plan };
    const memory = this.ledger.construct(runtime, shape, plan);
    const holder = this.ledger.holderOf(memory);
    if (!holder) throw new Error("Missing shared guest holder");
    holder.scope = "shared-guest";
    const record: SharedGuestRecord = {
      id: Symbol("waffle.shared-guest"),
      runtime,
      owner,
      plan,
      holder,
      aliases: new Map(),
      calls: new Map(),
      sequences: new Map(),
      buffers: new WeakSet(),
      memory,
      phase: ChargeState.Live,
      fence: "pending",
      safety: undefined,
    };
    this.sharedGuests.set(record.id, record);
    this.trackSharedGuestBuffer(record, memory.buffer);
    return this.sharedGuestLease(record);
  }
  /** The alias a process plan names, still reserved and unclaimed by an admission. */
  reservedAlias(runtime: symbol, plan: AliasClaim): SharedGuestAliasRecord {
    const alias = this.aliases.get(plan.guest.alias);
    if (
      !alias ||
      alias.backing.runtime !== runtime ||
      !sameBackingOwner(alias.backing.owner, plan.guest.owner) ||
      plan.pid !== alias.backing.owner.pid
    )
      throw new TypeError("Shared guest alias scope mismatch");
    this.assertSharedGuestAdmission(alias.backing);
    if (alias.phase !== AliasPhase.Reserved || alias.admission !== AliasAdmission.Unclaimed)
      throw new Error("Shared guest alias already admitted");
    return alias;
  }
  bindTicket(alias: SharedGuestAliasRecord | undefined, ticket: AliasTicket): void {
    if (!alias) return;
    alias.admission = AliasAdmission.Launched;
    alias.ticket = ticket;
  }
  fail(alias: SharedGuestAliasRecord): void {
    this.failSharedGuest(alias.backing);
  }
  /** A collected holder's backing has no record left to retire. */
  forget(holder: Holder): void {
    for (const record of this.sharedGuests.values())
      if (record.holder === holder) this.sharedGuests.delete(record.id);
  }
  snapshots(): SharedGuestSnapshot[] {
    return Array.from(this.sharedGuests.values(), (record) => this.sharedGuestSnapshot(record));
  }
  /** A disposed runtime can no longer prove its backings' Workers stopped. */
  disposeRuntime(runtime: symbol): void {
    for (const record of this.sharedGuests.values())
      if (record.runtime === runtime && record.phase !== ChargeState.AwaitingCollection)
        this.failSharedGuest(record);
  }
  private sharedGuestLease(record: SharedGuestRecord): SharedGuestBacking {
    return Object.freeze({
      id: record.id,
      owner: record.owner,
      alias: (role: SharedGuestAliasRole) => this.sharedGuestAlias(record, role),
      continuation: (call: SharedGuestCallKey) => this.sharedGuestContinuation(record, call),
      seal: (_winner: ProcessExit) => {
        if (record.phase !== ChargeState.Live) return;
        record.phase = ChargeState.Draining;
        record.holder.state = ChargeState.Draining;
      },
      fence: (input: SharedGuestFence) => this.sharedGuestFence(record, input),
      fail: (_cause: unknown) => this.failSharedGuest(record),
      retire: () => this.retireSharedGuest(record),
    });
  }
  private assertSharedGuestAdmission(record: SharedGuestRecord): void {
    if (!this.ledger.isOpen(record.runtime) || record.phase !== ChargeState.Live)
      throw new Error("Shared guest backing admission is sealed");
  }
  private sharedGuestAlias(
    record: SharedGuestRecord,
    input: SharedGuestAliasRole,
  ): SharedGuestAlias {
    this.assertSharedGuestAdmission(record);
    const role = this.sharedGuestRole(record, input);
    const item: SharedGuestAliasRecord = {
      backing: record,
      role,
      phase: AliasPhase.Reserved,
      admission: AliasAdmission.Unclaimed,
      ticket: undefined,
      physicalStop: false,
      exposure: "local",
      stop: undefined,
    };
    const alias: SharedGuestAlias = Object.freeze({
      id: Symbol("waffle.shared-guest.alias"),
      transfer: () => this.transferSharedGuest(item, alias.id),
      abortBeforeTransfer: () => this.abortSharedGuestAlias(item),
      stop: (lifecycle: SharedGuestStop) => this.stopSharedGuestAlias(item, alias.id, lifecycle),
      failed: (_cause: unknown) => {
        if (item.phase === AliasPhase.Stopped || item.phase === AliasPhase.Aborted) return;
        item.phase = AliasPhase.Retained;
        this.failSharedGuest(record);
      },
    });
    record.aliases.set(role.kind === "service" ? SERVICE_ALIAS : role.thread.tid, item);
    this.aliases.set(alias, item);
    return alias;
  }
  private sharedGuestRole(
    record: SharedGuestRecord,
    input: SharedGuestAliasRole,
  ): SharedGuestAliasRole {
    const sibling = record.aliases.values().next().value;
    if (sibling && (sibling.role.kind === "image") !== (input.kind === "image"))
      throw new TypeError("Shared guest image aliases cannot share a backing with other roles");
    if (input.kind === "service") {
      if (!Number.isSafeInteger(input.incarnation) || input.incarnation < 0)
        throw new TypeError("Invalid shared guest service incarnation");
      if (record.aliases.has(SERVICE_ALIAS))
        throw new Error("Shared guest service already reserved");
      return Object.freeze({ kind: "service", incarnation: input.incarnation });
    }
    if (
      !sameBackingOwner(record.owner, input.thread) ||
      !Number.isSafeInteger(input.thread.tid) ||
      input.thread.tid < 0
    )
      throw new TypeError("Invalid shared guest thread incarnation");
    if (record.aliases.has(input.thread.tid))
      throw new Error("Shared guest thread already reserved");
    return Object.freeze({
      kind: input.kind,
      thread: Object.freeze({ ...record.owner, tid: input.thread.tid }),
    });
  }
  private transferSharedGuest(
    alias: SharedGuestAliasRecord,
    id: symbol,
  ): Readonly<{ memory: WebAssembly.Memory; alias: symbol }> {
    this.assertSharedGuestAdmission(alias.backing);
    if (alias.phase !== AliasPhase.Reserved || alias.admission !== AliasAdmission.Launched)
      throw new Error("Shared guest alias must launch before transfer");
    const memory = alias.backing.memory;
    if (!memory) throw new Error("Shared guest backing is retired");
    this.trackSharedGuestBuffer(alias.backing, memory.buffer);
    alias.phase = AliasPhase.Transferred;
    alias.exposure = "escaped";
    return Object.freeze({ memory, alias: id });
  }
  private abortSharedGuestAlias(alias: SharedGuestAliasRecord): void {
    if (alias.phase === AliasPhase.Aborted) return;
    if (
      alias.phase !== AliasPhase.Reserved ||
      (alias.admission !== AliasAdmission.Unclaimed && alias.admission !== AliasAdmission.Settled)
    )
      throw new Error("Shared guest alias cannot abort after Worker launch");
    alias.phase = AliasPhase.Aborted;
  }
  private stopSharedGuestAlias(
    alias: SharedGuestAliasRecord,
    id: symbol,
    lifecycle: SharedGuestStop,
  ): Promise<SharedGuestStopReceipt> {
    if (alias.stop) return alias.stop;
    if (
      alias.admission !== AliasAdmission.Launched ||
      (alias.phase !== AliasPhase.Transferred &&
        alias.phase !== AliasPhase.Reserved &&
        alias.phase !== AliasPhase.Retained)
    )
      throw new Error("Shared guest stop requires its launched Worker");
    if (
      alias.role.kind === "service" &&
      alias.exposure === "escaped" &&
      alias.backing.fence !== "passed"
    )
      throw new Error("Shared guest service stop requires its safety fence");
    alias.stop = Promise.resolve().then(() => this.finishSharedGuestStop(alias, id, lifecycle));
    return alias.stop;
  }
  private async finishSharedGuestStop(
    alias: SharedGuestAliasRecord,
    id: symbol,
    lifecycle: SharedGuestStop,
  ): Promise<SharedGuestStopReceipt> {
    const errors: unknown[] = [];
    // An idle failure still requires an attempt to stop and clean this Worker.
    for (const step of [lifecycle.idle, lifecycle.terminate, lifecycle.cleanup]) {
      try {
        await step();
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length) {
      alias.phase = AliasPhase.Retained;
      this.failSharedGuest(alias.backing);
      alias.ticket?.failed(errors);
      alias.ticket = undefined;
      throw new AggregateError(errors, "Shared guest Worker stop failed");
    }
    alias.physicalStop = true;
    if (alias.phase !== AliasPhase.Retained) alias.phase = AliasPhase.Stopped;
    try {
      alias.ticket?.stopped();
      alias.ticket = undefined;
    } catch (error) {
      alias.phase = AliasPhase.Retained;
      this.failSharedGuest(alias.backing);
      throw error;
    }
    return Object.freeze({ alias: id });
  }
  private sharedGuestContinuation(
    record: SharedGuestRecord,
    call: SharedGuestCallKey,
  ): BackingContinuation {
    this.assertSharedGuestAdmission(record);
    if (
      !sameBackingOwner(record.owner, call.thread) ||
      !Number.isSafeInteger(call.thread.tid) ||
      call.thread.tid < 0 ||
      !Number.isSafeInteger(call.sequence) ||
      call.sequence < 0
    )
      throw new TypeError("Invalid shared guest call incarnation");
    const key = `${call.thread.tid}:${call.sequence}`;
    const last = record.sequences.get(call.thread.tid) ?? -1;
    if (call.sequence <= last) throw new Error("Shared guest call already admitted");
    const source = record.aliases.get(call.thread.tid);
    if (
      !source ||
      (source.phase !== AliasPhase.Reserved && source.phase !== AliasPhase.Transferred)
    )
      throw new Error("Shared guest call requires its live thread alias");
    record.sequences.set(call.thread.tid, call.sequence);
    const item: SharedGuestContinuationRecord = {
      phase: ContinuationPhase.Active,
      retained: new Map(),
      settlement: undefined,
    };
    record.calls.set(key, item);
    return Object.freeze({
      id: Symbol("waffle.shared-guest.continuation"),
      retain: (buffer: SharedArrayBuffer) => this.retainSharedGuestBuffer(record, item, buffer),
      settle: (close: () => void | Promise<void>) => {
        if (item.settlement) return item.settlement;
        if (item.phase !== ContinuationPhase.Active)
          throw new Error("Shared guest continuation is retained");
        item.phase = ContinuationPhase.Closing;
        item.settlement = Promise.resolve().then(() =>
          this.settleSharedGuestContinuation(record, key, item, close),
        );
        return item.settlement;
      },
      failed: (_cause: unknown) => {
        if (item.phase === ContinuationPhase.Settled) return;
        item.phase = ContinuationPhase.Retained;
        this.failSharedGuest(record);
      },
    });
  }
  private async settleSharedGuestContinuation(
    record: SharedGuestRecord,
    key: string,
    item: SharedGuestContinuationRecord,
    close: () => void | Promise<void>,
  ): Promise<void> {
    try {
      await close();
      if (item.retained.size)
        throw new Error("Shared guest continuation still owns captured buffers");
      if (item.phase === ContinuationPhase.Retained)
        throw new Error("Shared guest continuation failed during retirement");
      item.phase = ContinuationPhase.Settled;
      record.calls.delete(key);
    } catch (error) {
      item.phase = ContinuationPhase.Retained;
      this.failSharedGuest(record);
      throw error;
    }
  }
  private trackSharedGuestBuffer(record: SharedGuestRecord, buffer: ArrayBufferLike): void {
    try {
      if (
        !(buffer instanceof SharedArrayBuffer) ||
        buffer.byteLength > record.plan.actualMaximumPages * PAGE_BYTES
      )
        throw new TypeError("Invalid shared guest backing buffer");
      if (record.buffers.has(buffer)) return;
      record.buffers.add(buffer);
      this.ledger.registerReceipt(record.holder, buffer);
    } catch (error) {
      this.failSharedGuest(record);
      throw error;
    }
  }
  private retainSharedGuestBuffer(
    record: SharedGuestRecord,
    item: SharedGuestContinuationRecord,
    buffer: SharedArrayBuffer,
  ): () => void {
    if (item.phase !== ContinuationPhase.Active && item.phase !== ContinuationPhase.Closing)
      throw new Error("Shared guest continuation is closed");
    try {
      this.trackSharedGuestBuffer(record, buffer);
    } catch (error) {
      item.phase = ContinuationPhase.Retained;
      this.failSharedGuest(record);
      throw error;
    }
    const id = Symbol("waffle.shared-guest.buffer");
    item.retained.set(id, buffer);
    return () => {
      item.retained.delete(id);
    };
  }
  private sharedGuestFence(
    record: SharedGuestRecord,
    input: SharedGuestFence,
  ): Promise<SharedGuestSafetyReceipt> {
    if (record.safety) return record.safety;
    if (record.phase !== ChargeState.Draining)
      throw new Error("Shared guest safety requires sealed admission");
    if (input.kind === "images") assertSharedGuestImagesStopping(record);
    record.safety = Promise.resolve().then(() => this.finishSharedGuestFence(record, input));
    return record.safety;
  }
  private async finishSharedGuestFence(
    record: SharedGuestRecord,
    input: SharedGuestFence,
  ): Promise<SharedGuestSafetyReceipt> {
    try {
      if (input.kind === "no-agent") this.assertSharedGuestRollback(record);
      else if (input.kind === "images") await this.settleSharedGuestImages(record, input);
      else await this.drainSharedGuestService(record, input);
      if (record.phase === ChargeState.Debt)
        throw new Error("Shared guest backing is retained as debt");
      record.fence = "passed";
      return Object.freeze({
        backing: record.id,
        kind: input.kind === "no-agent" ? "no-agent" : "fenced",
      });
    } catch (error) {
      record.fence = "failed";
      this.failSharedGuest(record);
      throw error;
    }
  }
  private assertSharedGuestRollback(record: SharedGuestRecord): void {
    if (record.sequences.size) throw new Error("Shared guest rollback has admitted calls");
    for (const alias of record.aliases.values())
      if (
        alias.exposure !== "local" ||
        (alias.phase !== AliasPhase.Aborted && alias.phase !== AliasPhase.Stopped)
      )
        throw new Error("Shared guest rollback has possible agents");
  }
  /**
   * The images fence: join the caller's revoke settlement and every image's stop, which
   * `assertSharedGuestImagesStopping` required to be under way. Each joined stop either proves its
   * Worker gone or retains the backing as debt, which the caller's debt check then reports, so a
   * Worker stop alone never releases the backing while another alias may still map it.
   */
  private async settleSharedGuestImages(
    record: SharedGuestRecord,
    input: Extract<SharedGuestFence, { kind: "images" }>,
  ): Promise<void> {
    await input.revoked;
    await Promise.allSettled(Array.from(record.aliases.values(), (alias) => alias.stop));
  }
  private async drainSharedGuestService(
    record: SharedGuestRecord,
    input: Extract<SharedGuestFence, { kind: "service" }>,
  ): Promise<void> {
    const service = this.aliases.get(input.alias);
    if (
      !service ||
      service.backing !== record ||
      service.role.kind !== "service" ||
      service.phase !== AliasPhase.Transferred
    )
      throw new TypeError("Shared guest safety service incarnation mismatch");
    await input.drain();
    for (const item of record.calls.values())
      if (item.phase !== ContinuationPhase.Settled)
        throw new Error("Shared guest service still owns continuations");
    this.assertSharedGuestSafety(record);
    await input.filesystem();
    this.assertSharedGuestSafety(record);
    await input.dispose();
  }
  private assertSharedGuestSafety(record: SharedGuestRecord): void {
    if (record.phase === ChargeState.Debt) throw new Error("Shared guest safety failed");
  }
  private failSharedGuest(record: SharedGuestRecord): void {
    if (record.phase === ChargeState.AwaitingCollection || record.phase === ChargeState.Debt)
      return;
    record.phase = ChargeState.Debt;
    record.holder.state = ChargeState.Debt;
  }
  private retireSharedGuest(record: SharedGuestRecord): Readonly<{ kind: BackingRetirement }> {
    if (record.phase === ChargeState.Debt || record.phase === ChargeState.AwaitingCollection)
      return { kind: record.phase };
    if (record.phase !== ChargeState.Draining || record.fence !== "passed")
      return { kind: "pending" };
    for (const alias of record.aliases.values())
      if (alias.phase !== AliasPhase.Stopped && alias.phase !== AliasPhase.Aborted)
        return { kind: "pending" };
    for (const item of record.calls.values())
      if (item.phase !== ContinuationPhase.Settled) return { kind: "pending" };
    if (record.memory) this.trackSharedGuestBuffer(record, record.memory.buffer);
    record.memory = undefined;
    record.phase = ChargeState.AwaitingCollection;
    record.holder.state = ChargeState.AwaitingCollection;
    return { kind: ChargeState.AwaitingCollection };
  }
  private sharedGuestSnapshot(record: SharedGuestRecord): SharedGuestSnapshot {
    const aliases = { reserved: 0, transferred: 0, retained: 0 };
    for (const alias of record.aliases.values())
      if (
        alias.phase === AliasPhase.Reserved ||
        alias.phase === AliasPhase.Transferred ||
        alias.phase === AliasPhase.Retained
      )
        aliases[alias.phase]++;
    const continuations = { active: 0, retained: 0 };
    for (const item of record.calls.values()) {
      if (item.phase === ContinuationPhase.Active || item.phase === ContinuationPhase.Closing)
        continuations.active++;
      if (item.phase === ContinuationPhase.Retained) continuations.retained++;
    }
    return {
      id: record.id,
      owner: record.owner,
      ...record.plan,
      phase: record.phase,
      aliases,
      continuations,
      fence: record.fence,
      chargedBytes: record.holder.chargedBytes,
    };
  }
}

/**
 * The images fence's precondition, checked before it changes anything: the backing holds only
 * image aliases, and each one is stopped, aborted, or has a stop under way.
 */
function assertSharedGuestImagesStopping(record: SharedGuestRecord): void {
  for (const alias of record.aliases.values()) {
    if (alias.role.kind !== "image")
      throw new TypeError("Shared guest images fence covers only image aliases");
    if (alias.stop || alias.phase === AliasPhase.Stopped || alias.phase === AliasPhase.Aborted)
      continue;
    throw new SharedGuestFenceOrderError(
      `Shared guest images fence before every image stopped: an alias is still ${alias.phase}`,
    );
  }
}
