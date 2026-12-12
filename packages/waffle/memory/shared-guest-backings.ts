// The lifecycle of each shared guest backing: the one shared Wasm memory the images of a threaded
// process map, the alias each image's Worker holds, the images fence once they stop, and
// retirement to collection. The page ledger charges the backing as one holder; this module
// decides when that charge may retire.

import type { ProcessExit } from "../proc/types.js"
import type { Holder } from "./charges.js"
import { PAGE_BYTES } from "./wasm-pages.js"
import { pages } from "./platform.js"
import { AliasAdmission, AliasPhase } from "./shared-guest-phases.js"
import {
  ChargeState,
  backingOwner,
  sameBackingOwner,
  type BackingRetirement,
  type BackingOwner,
  type SharedGuestAlias,
  type SharedGuestBacking,
  type SharedGuestFence,
  SharedGuestFenceOrderError,
  type SharedGuestMemoryPlan,
  type SharedGuestMemoryShape,
  type SharedGuestSafetyReceipt,
  type SharedGuestSnapshot,
  type SharedGuestStop,
  type SharedGuestStopReceipt,
} from "./shared-guest.js"

/** What a shared guest backing needs from the page ledger that charges it. */
export interface BackingLedger {
  isOpen(runtime: symbol): boolean
  /** Charges the backing as the runtime's guest memory, then constructs it natively. */
  construct(
    runtime: symbol,
    shape: SharedGuestMemoryShape,
    plan: SharedGuestMemoryPlan,
  ): WebAssembly.Memory
  holderOf(value: object): Holder | undefined
  registerReceipt(holder: Holder, target: object): void
}
/** A process plan's claim on an alias. Its fields are read only as the checks need them. */
type AliasClaim = Readonly<{
  pid: number
  guest: Readonly<{ alias: SharedGuestAlias; owner: BackingOwner }>
}>
/** The admission ticket a launched alias reports its Worker's stop to. */
interface AliasTicket {
  stopped(): void
  failed(errors: readonly unknown[]): void
}
interface SharedGuestRecord {
  readonly id: symbol
  readonly runtime: symbol
  readonly owner: BackingOwner
  readonly plan: SharedGuestMemoryPlan
  readonly holder: Holder
  /** Each image's alias, keyed by its tid. */
  readonly aliases: Map<number, SharedGuestAliasRecord>
  readonly buffers: WeakSet<SharedArrayBuffer>
  memory: WebAssembly.Memory | undefined
  phase: SharedGuestSnapshot["phase"]
  fence: SharedGuestSnapshot["fence"]
  safety: Promise<SharedGuestSafetyReceipt> | undefined
}
export interface SharedGuestAliasRecord {
  readonly backing: SharedGuestRecord
  phase: AliasPhase
  admission: AliasAdmission
  ticket: AliasTicket | undefined
  physicalStop: boolean
  exposure: "local" | "escaped"
  stop: Promise<SharedGuestStopReceipt> | undefined
}
export class SharedGuestBackings {
  private readonly sharedGuests = new Map<symbol, SharedGuestRecord>()
  private readonly aliases = new WeakMap<SharedGuestAlias, SharedGuestAliasRecord>()
  constructor(private readonly ledger: BackingLedger) {}

  create(
    runtime: symbol,
    input: SharedGuestMemoryPlan & Readonly<{ owner: BackingOwner }>,
  ): SharedGuestBacking {
    if (!this.ledger.isOpen(runtime)) throw new Error("Reservation runtime is disposed")
    const owner = backingOwner(input.owner)
    const plan = Object.freeze({
      initialPages: pages(input.initialPages),
      actualMaximumPages: pages(input.actualMaximumPages),
      sourceMaximumPages: pages(input.sourceMaximumPages),
    })
    if (
      plan.initialPages > plan.actualMaximumPages ||
      plan.actualMaximumPages > plan.sourceMaximumPages
    )
      throw new RangeError("Incompatible shared guest memory limits")
    for (const existing of this.sharedGuests.values())
      if (
        existing.runtime === runtime &&
        sameBackingOwner(existing.owner, owner) &&
        !unlaunchedRollback(existing)
      )
        throw new Error("Shared guest process incarnation already owns a backing")
    const shape: SharedGuestMemoryShape = { kind: "shared-guest", ...plan }
    const memory = this.ledger.construct(runtime, shape, plan)
    const holder = this.ledger.holderOf(memory)
    if (!holder) throw new Error("Missing shared guest holder")
    holder.scope = "shared-guest"
    const record: SharedGuestRecord = {
      id: Symbol("waffle.shared-guest"),
      runtime,
      owner,
      plan,
      holder,
      aliases: new Map(),
      buffers: new WeakSet(),
      memory,
      phase: ChargeState.Live,
      fence: "pending",
      safety: undefined,
    }
    this.sharedGuests.set(record.id, record)
    this.trackSharedGuestBuffer(record, memory.buffer)
    return this.sharedGuestLease(record)
  }
  /** The alias a process plan names, still reserved and unclaimed by an admission. */
  reservedAlias(runtime: symbol, plan: AliasClaim): SharedGuestAliasRecord {
    const alias = this.aliases.get(plan.guest.alias)
    if (
      !alias ||
      alias.backing.runtime !== runtime ||
      !sameBackingOwner(alias.backing.owner, plan.guest.owner) ||
      plan.pid !== alias.backing.owner.pid
    )
      throw new TypeError("Shared guest alias scope mismatch")
    this.assertSharedGuestAdmission(alias.backing)
    if (alias.phase !== AliasPhase.Reserved || alias.admission !== AliasAdmission.Unclaimed)
      throw new Error("Shared guest alias already admitted")
    return alias
  }
  bindTicket(alias: SharedGuestAliasRecord | undefined, ticket: AliasTicket): void {
    if (!alias) return
    alias.admission = AliasAdmission.Launched
    alias.ticket = ticket
  }
  fail(alias: SharedGuestAliasRecord): void {
    this.failSharedGuest(alias.backing)
  }
  /** A collected holder's backing has no record left to retire. */
  forget(holder: Holder): void {
    for (const record of this.sharedGuests.values())
      if (record.holder === holder) this.sharedGuests.delete(record.id)
  }
  snapshots(): SharedGuestSnapshot[] {
    return Array.from(this.sharedGuests.values(), (record) => this.sharedGuestSnapshot(record))
  }
  /** A disposed runtime can no longer prove its backings' Workers stopped. */
  disposeRuntime(runtime: symbol): void {
    for (const record of this.sharedGuests.values())
      if (record.runtime === runtime && record.phase !== ChargeState.AwaitingCollection)
        this.failSharedGuest(record)
  }
  private sharedGuestLease(record: SharedGuestRecord): SharedGuestBacking {
    return Object.freeze({
      id: record.id,
      owner: record.owner,
      alias: (tid: number) => this.sharedGuestAlias(record, tid),
      seal: (_winner: ProcessExit) => sealSharedGuest(record),
      fence: (input: SharedGuestFence) => this.sharedGuestFence(record, input),
      fail: (_cause: unknown) => this.failSharedGuest(record),
      retire: () => this.retireSharedGuest(record),
    })
  }
  private assertSharedGuestAdmission(record: SharedGuestRecord): void {
    if (!this.ledger.isOpen(record.runtime) || record.phase !== ChargeState.Live)
      throw new Error("Shared guest backing admission is sealed")
  }
  private sharedGuestAlias(record: SharedGuestRecord, tid: number): SharedGuestAlias {
    this.assertSharedGuestAdmission(record)
    if (!Number.isSafeInteger(tid) || tid < 0) throw new TypeError("Invalid shared guest image tid")
    if (record.aliases.has(tid)) throw new Error("Shared guest image already reserved")
    const item: SharedGuestAliasRecord = {
      backing: record,
      phase: AliasPhase.Reserved,
      admission: AliasAdmission.Unclaimed,
      ticket: undefined,
      physicalStop: false,
      exposure: "local",
      stop: undefined,
    }
    const alias: SharedGuestAlias = Object.freeze({
      id: Symbol("waffle.shared-guest.alias"),
      transfer: () => this.transferSharedGuest(item, alias.id),
      abortBeforeTransfer: () => this.abortSharedGuestAlias(item),
      stop: (lifecycle: SharedGuestStop) => this.stopSharedGuestAlias(item, alias.id, lifecycle),
      failed: (_cause: unknown) => {
        if (item.phase === AliasPhase.Stopped || item.phase === AliasPhase.Aborted) return
        item.phase = AliasPhase.Retained
        this.failSharedGuest(record)
      },
    })
    record.aliases.set(tid, item)
    this.aliases.set(alias, item)
    return alias
  }
  private transferSharedGuest(
    alias: SharedGuestAliasRecord,
    id: symbol,
  ): Readonly<{ memory: WebAssembly.Memory; alias: symbol }> {
    this.assertSharedGuestAdmission(alias.backing)
    if (alias.phase !== AliasPhase.Reserved || alias.admission !== AliasAdmission.Launched)
      throw new Error("Shared guest alias must launch before transfer")
    const memory = alias.backing.memory
    if (!memory) throw new Error("Shared guest backing is retired")
    this.trackSharedGuestBuffer(alias.backing, memory.buffer)
    alias.phase = AliasPhase.Transferred
    alias.exposure = "escaped"
    return Object.freeze({ memory, alias: id })
  }
  private abortSharedGuestAlias(alias: SharedGuestAliasRecord): void {
    if (alias.phase === AliasPhase.Aborted) return
    if (
      alias.phase !== AliasPhase.Reserved ||
      (alias.admission !== AliasAdmission.Unclaimed && alias.admission !== AliasAdmission.Settled)
    )
      throw new Error("Shared guest alias cannot abort after Worker launch")
    alias.phase = AliasPhase.Aborted
  }
  private stopSharedGuestAlias(
    alias: SharedGuestAliasRecord,
    id: symbol,
    lifecycle: SharedGuestStop,
  ): Promise<SharedGuestStopReceipt> {
    if (alias.stop) return alias.stop
    if (
      alias.admission !== AliasAdmission.Launched ||
      (alias.phase !== AliasPhase.Transferred &&
        alias.phase !== AliasPhase.Reserved &&
        alias.phase !== AliasPhase.Retained)
    )
      throw new Error("Shared guest stop requires its launched Worker")
    alias.stop = Promise.resolve().then(() => this.finishSharedGuestStop(alias, id, lifecycle))
    return alias.stop
  }
  private async finishSharedGuestStop(
    alias: SharedGuestAliasRecord,
    id: symbol,
    lifecycle: SharedGuestStop,
  ): Promise<SharedGuestStopReceipt> {
    const errors: unknown[] = []
    // An idle failure still requires an attempt to stop and clean this Worker.
    for (const step of [lifecycle.idle, lifecycle.terminate, lifecycle.cleanup]) {
      try {
        await step()
      } catch (error) {
        errors.push(error)
      }
    }
    if (errors.length) {
      alias.phase = AliasPhase.Retained
      this.failSharedGuest(alias.backing)
      alias.ticket?.failed(errors)
      alias.ticket = undefined
      throw new AggregateError(errors, "Shared guest Worker stop failed")
    }
    alias.physicalStop = true
    if (alias.phase !== AliasPhase.Retained) alias.phase = AliasPhase.Stopped
    try {
      alias.ticket?.stopped()
      alias.ticket = undefined
    } catch (error) {
      alias.phase = AliasPhase.Retained
      this.failSharedGuest(alias.backing)
      throw error
    }
    return Object.freeze({ alias: id })
  }
  private trackSharedGuestBuffer(record: SharedGuestRecord, buffer: ArrayBufferLike): void {
    try {
      if (
        !(buffer instanceof SharedArrayBuffer) ||
        buffer.byteLength > record.plan.actualMaximumPages * PAGE_BYTES
      )
        throw new TypeError("Invalid shared guest backing buffer")
      if (record.buffers.has(buffer)) return
      record.buffers.add(buffer)
      this.ledger.registerReceipt(record.holder, buffer)
    } catch (error) {
      this.failSharedGuest(record)
      throw error
    }
  }
  private sharedGuestFence(
    record: SharedGuestRecord,
    input: SharedGuestFence,
  ): Promise<SharedGuestSafetyReceipt> {
    if (record.safety) return record.safety
    // A rollback ends admission itself: no outcome seals a launch that never ran.
    if (input.kind === "no-agent") sealSharedGuest(record)
    if (record.phase !== ChargeState.Draining)
      throw new Error("Shared guest safety requires sealed admission")
    if (input.kind === "images") assertSharedGuestImagesStopping(record)
    record.safety = Promise.resolve().then(() => this.finishSharedGuestFence(record, input))
    return record.safety
  }
  private async finishSharedGuestFence(
    record: SharedGuestRecord,
    input: SharedGuestFence,
  ): Promise<SharedGuestSafetyReceipt> {
    try {
      if (input.kind === "no-agent") this.assertSharedGuestRollback(record)
      else await this.settleSharedGuestImages(record, input)
      if (record.phase === ChargeState.Debt)
        throw new Error("Shared guest backing is retained as debt")
      record.fence = "passed"
      return Object.freeze({
        backing: record.id,
        kind: input.kind === "no-agent" ? "no-agent" : "fenced",
      })
    } catch (error) {
      record.fence = "failed"
      this.failSharedGuest(record)
      throw error
    }
  }
  private assertSharedGuestRollback(record: SharedGuestRecord): void {
    for (const alias of record.aliases.values())
      if (
        alias.exposure !== "local" ||
        (alias.phase !== AliasPhase.Aborted && alias.phase !== AliasPhase.Stopped)
      )
        throw new Error("Shared guest rollback has possible agents")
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
    await input.revoked
    await Promise.allSettled(Array.from(record.aliases.values(), (alias) => alias.stop))
  }
  private failSharedGuest(record: SharedGuestRecord): void {
    if (record.phase === ChargeState.AwaitingCollection || record.phase === ChargeState.Debt) return
    record.phase = ChargeState.Debt
    record.holder.state = ChargeState.Debt
  }
  private retireSharedGuest(record: SharedGuestRecord): Readonly<{ kind: BackingRetirement }> {
    if (record.phase === ChargeState.Debt || record.phase === ChargeState.AwaitingCollection)
      return { kind: record.phase }
    if (record.phase !== ChargeState.Draining || record.fence !== "passed")
      return { kind: "pending" }
    for (const alias of record.aliases.values())
      if (alias.phase !== AliasPhase.Stopped && alias.phase !== AliasPhase.Aborted)
        return { kind: "pending" }
    if (record.memory) this.trackSharedGuestBuffer(record, record.memory.buffer)
    record.memory = undefined
    record.phase = ChargeState.AwaitingCollection
    record.holder.state = ChargeState.AwaitingCollection
    return { kind: ChargeState.AwaitingCollection }
  }
  private sharedGuestSnapshot(record: SharedGuestRecord): SharedGuestSnapshot {
    const aliases = { reserved: 0, transferred: 0, retained: 0 }
    for (const alias of record.aliases.values())
      if (
        alias.phase === AliasPhase.Reserved ||
        alias.phase === AliasPhase.Transferred ||
        alias.phase === AliasPhase.Retained
      )
        aliases[alias.phase]++
    return {
      id: record.id,
      owner: record.owner,
      ...record.plan,
      phase: record.phase,
      aliases,
      fence: record.fence,
      chargedBytes: record.holder.chargedBytes,
    }
  }
}

/** End admission: no alias may be reserved, admitted or transferred from here. */
function sealSharedGuest(record: SharedGuestRecord): void {
  if (record.phase !== ChargeState.Live) return
  record.phase = ChargeState.Draining
  record.holder.state = ChargeState.Draining
}

/**
 * The images fence's precondition, checked before it changes anything: every image alias is
 * stopped, aborted, or has a stop under way.
 */
function assertSharedGuestImagesStopping(record: SharedGuestRecord): void {
  for (const alias of record.aliases.values()) {
    if (alias.stop || alias.phase === AliasPhase.Stopped || alias.phase === AliasPhase.Aborted)
      continue
    throw new SharedGuestFenceOrderError(
      `Shared guest images fence before every image stopped: an alias is still ${alias.phase}`,
    )
  }
}

/** An exec that never launched can retry the same generation. Its old backing and receipts
 * remain distinct and fully charged until collection. A live or exposed image keeps its claim. */
function unlaunchedRollback(record: SharedGuestRecord): boolean {
  if (record.phase !== ChargeState.AwaitingCollection) return false
  for (const alias of record.aliases.values()) {
    if (alias.phase !== AliasPhase.Aborted) return false
  }
  return true
}
