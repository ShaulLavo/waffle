import { issueGraphicsRetention, type GraphicsControlRetention } from "./graphics-retention.js";
import {
  CONTROL_GRANT_BYTES,
  CONTROL_GRANT_STATE_BYTES,
  consumedControlBytes,
  type SharedControlGrant,
} from "./control.js";
import { objectFreeze } from "../proc/intrinsics/core.js";
import { AliasAdmission, AliasPhase } from "./shared-guest-phases.js";
import { SharedMemoryAdmissionError, SharedMemoryRefusalKind } from "./shared-memory-refusal.js";
export { SharedMemoryAdmissionError, type SharedMemoryRefusal } from "./shared-memory-refusal.js";
import type { MemoryDeclaration } from "./declarations.js";
import {
  PAGE_BYTES,
  chargeBytes,
  shapeBytes,
  type AllocationShape,
  type BufferShape,
  type GroupMemoryShape,
  type Holder,
  type HolderLabel,
  type ReservationShape,
  type RuntimeBufferLabel,
} from "./charges.js";
export { PAGE_BYTES } from "./charges.js";
import { SharedGuestBackings, type SharedGuestAliasRecord } from "./shared-guest-backings.js";
import {
  ChargeState,
  type BackingOwner,
  type SharedGuestAlias,
  type SharedGuestMemoryPlan,
  type SharedGuestSnapshot,
  type SharedGuestSource,
} from "./shared-guest.js";
export type {
  BackingContinuation,
  BackingOwner,
  SharedGuestAlias,
  SharedGuestAliasRole,
  SharedGuestBacking,
  SharedGuestCallKey,
  SharedGuestFence,
  SharedGuestMemoryPlan,
  SharedGuestSafetyReceipt,
  SharedGuestSnapshot,
  SharedGuestSource,
  SharedGuestStop,
  SharedGuestStopReceipt,
  SharedGuestThreadKey,
} from "./shared-guest.js";

import {
  bytes,
  pages,
  validatePlatform,
  type ReservedBytes,
  type WasmPages,
  type SharedMemoryPlatform,
} from "./platform.js";
export { bytes, pages, declareSharedMemoryPlatform } from "./platform.js";
export type {
  ReservedBytes,
  WasmPages,
  CountedKinds,
  SharedMemoryPlatform,
  SharedMemoryDeclaration,
} from "./platform.js";
export const UNBOUNDED_GROUP_MAXIMUM_PAGES = 65_536;
export const BOUNDED_GROUP_MAXIMUM_PAGES = 16_384;
export interface SharedMemorySnapshot {
  readonly platform: SharedMemoryPlatform;
  readonly budgetBytes: number | null;
  readonly reservedBytes: number;
  readonly availableBytes: number | null;
  readonly awaitingReleaseBytes: number;
  readonly debtBytes: number;
  readonly effectiveBudgetBytes: number | null;
  readonly contradictions: readonly SharedMemoryContradiction[];
  readonly sharedGuests: readonly SharedGuestSnapshot[];
  readonly holders: readonly {
    readonly label: HolderLabel;
    readonly shape: ReservationShape;
    readonly scope: Holder["scope"];
    readonly state: ChargeState;
    readonly declaredBytes: number;
    readonly grownBytes: number | null;
  }[];
}

interface SharedMemoryContradiction {
  readonly label: string;
  readonly requestedBytes: number;
  readonly totalChargedBytesAfterRefund: number;
}
export interface Headroom {
  readonly bytes: ReservedBytes;
}
export type GroupBacking =
  | {
      readonly kind: "growable";
      readonly memory: WebAssembly.Memory;
      readonly maximumPages: WasmPages;
      exposed: boolean;
    }
  | {
      readonly kind: "fixed";
      readonly memory: WebAssembly.Memory;
      readonly pages: WasmPages;
      exposed: boolean;
    };
export interface GroupMemorySource {
  control(length: number): SharedArrayBuffer;
  create(shape: GroupMemoryShape, headroom: Headroom | null): GroupBacking;
  /**
   * The group ended and every exit it waits for is proven. `unmapped` is false when a member
   * was released without that proof: the backing may still be pooled, but never refunded.
   */
  retire(backing: GroupBacking, unmapped: boolean): void;
  /** `buffer` was handed out beyond the runtime: it keeps the backing charged until collected. */
  expose(backing: GroupBacking, buffer: SharedArrayBuffer): void;
  failed(backing: GroupBacking): void;
}
export interface ReservationSizing {
  groupShape(maximumPages?: number): GroupMemoryShape;
}
export type ProcessGuestPlan =
  | { readonly kind: "declared"; readonly memories: readonly MemoryDeclaration[] }
  | { readonly kind: "undeclared" }
  | { readonly kind: "group" }
  | {
      readonly kind: "shared-alias";
      readonly alias: SharedGuestAlias;
      readonly owner: BackingOwner;
    };
/** How a process relates to the memory group: outside it, or joining the group a parent created. */
export const GroupPlan = objectFreeze({ NONE: "none", JOIN: "join" } as const);
export type GroupPlan = (typeof GroupPlan)[keyof typeof GroupPlan];

export interface ProcessPlan {
  readonly pid: number;
  readonly executable: string;
  readonly guest: ProcessGuestPlan;
  readonly group: GroupPlan | { readonly create: GroupMemoryShape };
  /** The process gets a filesystem connection; adopted roots already own theirs. Among a
   * shared guest's Workers, the service and every image have one; a thread-route guest has none. */
  readonly connection: boolean;
  readonly controls: boolean;
}
export interface Ticket {
  retainControlsForGraphics(): GraphicsControlRetention;
  readonly control: SharedControlGrant;
  readonly group: Headroom | null;
  abort(): void;
  launched(): LaunchedTicket;
}
export interface LaunchedTicket {
  controlAllocated(buffer: SharedArrayBuffer): void;
  stopped(unmapped?: boolean): void;
  failed(errors: readonly unknown[]): void;
}
export interface BufferCharge {
  /** Whether the ledger still holds this charge; false once released or collected. */
  readonly charged: boolean;
  /** Mark the buffer handed out beyond this runtime without holding it strongly. */
  expose(): void;
  /** Hold the buffer across runtime disposal and page wrapper collection until exit proof. */
  defer(): void;
  /** End a guest-mapping hold once exit is proven, letting collection or immediate refund retire it. */
  undefer(): void;
  /** Keep the buffer charged as debt permanently once its holder's exit cannot be proven. */
  unproven(): void;
  /** Return the buffer's charge if still live and unexposed, even after collection. */
  release(): void;
}
export interface RuntimeReservations {
  readonly sizing: ReservationSizing;
  readonly groups: GroupMemorySource;
  readonly sharedGuests: SharedGuestSource;
  buffer(label: RuntimeBufferLabel, shape: BufferShape): SharedArrayBuffer;
  /** Admits the data segments a filesystem root may still build, as one promise charged at its
   * full amount on every platform, before any consumer starts. The owner builds each segment
   * later, in another agent, so nothing is constructed or charged again when one appears. The
   * promise lasts as long as this page can reach `root`. That receipt proves local reachability
   * only: not that another agent closed, and not that a segment was reclaimed. The returned
   * function withdraws the promise when construction of the tree fails afterwards. */
  dataCapacity(root: SharedArrayBuffer, bytes: ReservedBytes): () => void;
  ownsBuffer(label: RuntimeBufferLabel, buffer: SharedArrayBuffer): boolean;
  /**
   * Records that a buffer this runtime constructed was handed out beyond it, to the application
   * or an embedder's Worker. Disposal then leaves its charge to finalization.
   */
  expose(buffer: SharedArrayBuffer): void;
  /** Keep the original charge on clone. Expose aliases that can outlive the private tree's stop proof. */
  retainAlias(original: SharedArrayBuffer, alias: SharedArrayBuffer, exposed: boolean): boolean;
  /**
   * Returns the charge for a buffer this runtime constructed, once nothing it started can reach
   * it any more: its owner dropped it and every Worker it was posted to has physically stopped.
   * The proof may arrive after disposal. A later finalization receipt only clears the record.
   * An exposed buffer waits for its own receipt.
   */
  release(label: RuntimeBufferLabel, buffer: SharedArrayBuffer): void;
  /**
   * Captures a handle to a buffer this runtime constructed without holding it strongly, so
   * finalization stays the backstop if the handle is never called while an explicit release or
   * exposure still applies if collection happens before finalization runs.
   */
  charge(label: RuntimeBufferLabel, buffer: SharedArrayBuffer): BufferCharge | undefined;
  admit(plan: ProcessPlan): Ticket;
  snapshot(): SharedMemorySnapshot;
  check(
    plan: ProcessPlan,
  ):
    | { readonly kind: "admitted" }
    | { readonly kind: "refused"; readonly error: SharedMemoryAdmissionError };
  dispose(): void;
}
export interface ReservationAllocator {
  buffer(shape: BufferShape): SharedArrayBuffer;
  memory(shape: GroupMemoryShape): WebAssembly.Memory;
}
const allocator: ReservationAllocator = {
  buffer(shape) {
    if (shape.kind === "fixed-buffer") return new SharedArrayBuffer(shape.length);
    const value: unknown = Reflect.construct(SharedArrayBuffer, [
      shape.initial,
      { maxByteLength: shape.maximum },
    ]);
    if (!(value instanceof SharedArrayBuffer)) throw new TypeError("invalid shared buffer");
    return value;
  },
  memory(shape) {
    const maximum = shape.kind === "fixed" ? shape.pages : shape.maximumPages;
    return new WebAssembly.Memory({
      initial: shape.kind === "fixed" ? maximum : 1,
      maximum,
      shared: true,
    });
  },
};
function nativeSharedGuestMemory(plan: SharedGuestMemoryPlan): WebAssembly.Memory {
  return new WebAssembly.Memory({
    initial: plan.initialPages,
    maximum: plan.actualMaximumPages,
    shared: true,
  });
}
function declaredGuestBytes(guest: Extract<ProcessGuestPlan, { kind: "declared" }>): number {
  let total = 0;
  for (const memory of guest.memories) total += memory.maximumPages * PAGE_BYTES;
  return total;
}
function guestBytes(platform: SharedMemoryPlatform, guest: ProcessGuestPlan): number {
  if (guest.kind !== "declared") return 0;
  let total = 0;
  for (const memory of guest.memories) {
    const counted =
      platform.kind === "unbounded" || memory.kind === "shared" || platform.counts.privateMemory;
    if (counted) total += memory.maximumPages * PAGE_BYTES;
  }
  return total;
}
function claimsSharedAlias(
  plan: ProcessPlan,
): plan is ProcessPlan & { readonly guest: Extract<ProcessGuestPlan, { kind: "shared-alias" }> } {
  return plan.guest.kind === "shared-alias";
}
function shapeKey(shape: GroupMemoryShape): string {
  return shape.kind === "fixed" ? `fixed:${shape.pages}` : `growable:${shape.maximumPages}`;
}

/**
 * Whether disposal can return a charge at once, which needs proof that nothing maps or reaches
 * its backing. Admission headroom and the filesystem's capacity promise have no backing. A
 * group qualifies once retired (idle or awaiting collection) with every member exit proven.
 * A lane the runtime minted itself, with its slot table and cells, goes only to the runtime's
 * own Workers, all stopped, unless a group exit is still unproven. Any other buffer, control buffers from
 * the shared allocator included, may be reachable from a public bootstrap object, so it waits
 * for its receipt.
 */
function refundable(holder: Holder, unprovenGroup: boolean): boolean {
  if (!holder.value && !holder.memory) return true;
  if (holder.exposed || holder.deferred || holder.unproven) return false;
  if (holder.label === "memory-group")
    return holder.state === ChargeState.Idle || holder.state === ChargeState.AwaitingCollection;
  if (
    holder.label === "filesystem-root" ||
    holder.label === "filesystem-slot-table" ||
    holder.label === "filesystem-cell"
  )
    return !unprovenGroup;
  return false;
}

export class SharedMemoryLedger {
  private next = 1;
  private readonly holders = new Map<number, Holder>();
  private readonly sharedGuests: SharedGuestBackings;
  private readonly runtimes = new Set<symbol>();
  private readonly weakReceipts = new Map<number, Holder>();
  private readonly values = new WeakMap<object, Holder>();
  private readonly headrooms = new WeakMap<Headroom, Holder>();
  /**
   * Page backing that disposal returned to admission before its collection receipt. The engine
   * may still hold it, so a native refusal counts it toward the cap it records.
   */
  private readonly uncollected = new Set<Holder>();
  /** Group memory wrappers already handed out, each with its own receipt. */
  private readonly exposedWrappers = new WeakSet<SharedArrayBuffer>();
  private readonly finalizer: { register(target: object, id: number): void };
  private ceiling: number | null = null;
  private readonly contradictions: SharedMemoryContradiction[] = [];
  constructor(
    private platform: SharedMemoryPlatform,
    private readonly allocations = allocator,
    finalizer: (receive: (id: number) => void) => { register(target: object, id: number): void } = (
      receive,
    ) => new FinalizationRegistry(receive),
    private readonly allocateSharedGuest = nativeSharedGuestMemory,
  ) {
    validatePlatform(platform);
    this.finalizer = finalizer((id) => this.collectReceipt(id));
    this.sharedGuests = new SharedGuestBackings({
      isOpen: (runtime) => this.runtimes.has(runtime),
      construct: (runtime, shape, plan) =>
        this.construct(runtime, "guest-memory", shape, null, () => this.allocateSharedGuest(plan)),
      holderOf: (value) => this.values.get(value),
      registerReceipt: (holder, target) => this.registerReceipt(holder, target),
    });
  }
  private collectReceipt(id: number): void {
    const holder = this.weakReceipts.get(id);
    if (!holder) return;
    this.weakReceipts.delete(id);
    holder.receipts--;
    if (this.uncollected.has(holder)) {
      if (!holder.receipts) this.uncollected.delete(holder);
      return;
    }
    if (holder.receipts || holder.state === ChargeState.Debt || holder.deferred || holder.unproven)
      return;
    if (holder.scope === "shared-guest" && holder.state !== ChargeState.AwaitingCollection) return;
    this.holders.delete(holder.id);
    this.sharedGuests.forget(holder);
  }

  openRuntime(platform: SharedMemoryPlatform): RuntimeReservations {
    validatePlatform(platform);
    // A later explicit override cannot erase debt or existing reservations.
    this.platform = platform;
    const runtime = Symbol("waffle.runtime.reservations");
    this.runtimes.add(runtime);
    const idle = new Map<string, GroupBacking[]>();
    const sizing: ReservationSizing = {
      groupShape: (maximum) =>
        platform.kind === "bounded"
          ? { kind: "fixed", pages: pages(maximum ?? BOUNDED_GROUP_MAXIMUM_PAGES) }
          : { kind: "growable", maximumPages: pages(maximum ?? UNBOUNDED_GROUP_MAXIMUM_PAGES) },
    };
    return {
      sizing,
      groups: {
        control: (length) =>
          this.construct(
            runtime,
            "control",
            { kind: "fixed-buffer", length: bytes(length) },
            null,
            () => this.allocations.buffer({ kind: "fixed-buffer", length: bytes(length) }),
          ),
        create: (shape, headroom) => this.group(runtime, idle, shape, headroom),
        retire: (backing, unmapped) => this.retireGroup(idle, backing, unmapped),
        expose: (backing, buffer) => this.exposeGroup(backing, buffer),
        failed: (backing) => this.debt(backing.memory),
      },
      sharedGuests: { create: (input) => this.sharedGuests.create(runtime, input) },
      buffer: (label, shape) =>
        this.construct(runtime, label, shape, null, () => this.allocations.buffer(shape)),
      dataCapacity: (root, amount) => this.promiseCapacity(runtime, root, amount),
      ownsBuffer: (label, buffer) => {
        const holder = this.values.get(buffer);
        return (
          holder?.runtime === runtime && holder.label === label && holder.state === ChargeState.Live
        );
      },
      expose: (buffer) => {
        const holder = this.values.get(buffer);
        if (holder?.runtime === runtime) holder.exposed = true;
      },
      release: (label, buffer) => this.releaseProven(buffer, runtime, label),
      charge: (label, buffer) => this.bufferCharge(runtime, label, buffer),
      retainAlias: (original, alias, exposed) => {
        const holder = this.values.get(original);
        if (holder?.runtime !== runtime || this.holders.get(holder.id) !== holder) return false;
        const existing = this.values.get(alias);
        if (existing && existing !== holder)
          throw new TypeError("Shared backing alias belongs to another reservation");
        if (exposed) holder.exposed = true;
        if (existing === holder) return true;
        this.values.set(alias, holder);
        this.registerReceipt(holder, alias);
        return true;
      },
      admit: (plan) => this.admit(runtime, plan),
      snapshot: () => this.snapshot(),
      check: (plan) => {
        try {
          this.validateSharedAlias(runtime, plan);
          this.validatePlan(plan);
          return { kind: "admitted" };
        } catch (error) {
          if (!(error instanceof SharedMemoryAdmissionError)) throw error;
          return { kind: "refused", error };
        }
      },
      dispose: () => {
        idle.clear();
        this.disposeRuntime(runtime);
      },
    };
  }
  snapshot(): SharedMemorySnapshot {
    const reserved = this.total();
    const budget = this.platform.kind === "bounded" ? this.platform.budgetBytes : null;
    const effective = this.effectiveBudget();
    return {
      platform: this.platform,
      budgetBytes: budget,
      reservedBytes: reserved,
      availableBytes: effective === null ? null : Math.max(0, effective - reserved),
      awaitingReleaseBytes: this.total(ChargeState.AwaitingCollection),
      debtBytes: this.total(ChargeState.Debt),
      effectiveBudgetBytes: effective,
      contradictions: this.contradictions.slice(),
      sharedGuests: this.sharedGuests.snapshots(),
      holders: Array.from(this.holders.values(), (holder) => ({
        label: holder.label,
        shape: holder.shape,
        scope: holder.scope,
        state: holder.state,
        declaredBytes: holder.declaredBytes,
        grownBytes:
          holder.memory?.deref()?.buffer.byteLength ?? holder.value?.deref()?.byteLength ?? null,
      })),
    };
  }
  private total(state?: ChargeState): number {
    let total = 0;
    for (const holder of this.holders.values())
      if (!state || holder.state === state) total += holder.chargedBytes;
    return total;
  }
  private effectiveBudget(): number | null {
    if (this.platform.kind === "unbounded") return this.ceiling;
    return Math.min(this.platform.budgetBytes, this.ceiling ?? Infinity);
  }
  private capacity(requested: number): void {
    const budget = this.effectiveBudget();
    if (budget === null) return;
    const available = Math.max(0, budget - this.total());
    if (requested <= available) return;
    throw new SharedMemoryAdmissionError({
      kind: SharedMemoryRefusalKind.BUDGET,
      requested: bytes(requested),
      available: bytes(available),
      budget: bytes(budget),
      awaitingRelease: bytes(this.total(ChargeState.AwaitingCollection)),
    });
  }
  private record(
    runtime: symbol,
    label: HolderLabel,
    shape: ReservationShape,
    declaredBytes: number,
    chargedBytes: number,
    scope: Holder["scope"],
    value?: SharedArrayBuffer,
    memory?: WebAssembly.Memory,
    state: ChargeState = ChargeState.Live,
  ): Holder {
    const holder: Holder = {
      id: this.next++,
      runtime,
      label,
      shape,
      scope,
      declaredBytes,
      chargedBytes,
      state,
      receipts: 0,
      exposed: false,
      deferred: false,
      unproven: false,
      ...(memory ? { memory: new WeakRef(memory) } : {}),
      ...(value ? { value: new WeakRef(value) } : {}),
    };
    this.holders.set(holder.id, holder);
    if (value) {
      this.values.set(value, holder);
      this.registerReceipt(holder, memory ?? value);
      if (memory) this.values.set(memory, holder);
    }
    return holder;
  }
  private promiseCapacity(runtime: symbol, root: SharedArrayBuffer, amount: number): () => void {
    const owner = this.values.get(root);
    if (
      owner?.runtime !== runtime ||
      owner.label !== "filesystem-root" ||
      owner.state !== ChargeState.Live
    )
      throw new TypeError("a capacity promise needs this runtime's live filesystem root");
    if (!Number.isSafeInteger(amount) || amount < 0) throw new RangeError("invalid capacity");
    if (!amount) return () => {};
    // The whole amount counts whatever the platform says about fixed buffers, as the growable
    // segment maxima it replaces did. It is its own holder: the root's record is untouched.
    this.capacity(amount);
    const holder = this.record(
      runtime,
      "filesystem-segment",
      { kind: "capacity-promise", bytes: bytes(amount) },
      amount,
      amount,
      "runtime",
    );
    try {
      this.registerReceipt(holder, root);
    } catch (error) {
      this.holders.delete(holder.id);
      throw error;
    }
    return () => {
      if (this.holders.get(holder.id) === holder) this.holders.delete(holder.id);
    };
  }
  private headroom(runtime: symbol, shape: GroupMemoryShape): Headroom {
    const charged = chargeBytes(this.platform, shape);
    const value = Object.freeze({ bytes: bytes(charged) });
    this.headrooms.set(
      value,
      this.record(runtime, "headroom", shape, shapeBytes(shape), charged, "ticket"),
    );
    return value;
  }
  private release(headroom: Headroom | null): void {
    if (!headroom) return;
    const holder = this.headrooms.get(headroom);
    if (!holder) return;
    this.holders.delete(holder.id);
    this.headrooms.delete(headroom);
  }
  private construct<T extends SharedArrayBuffer | WebAssembly.Memory>(
    runtime: symbol,
    label: HolderLabel,
    shape: AllocationShape,
    headroom: Headroom | null,
    create: () => T,
  ): T {
    this.release(headroom);
    const charged = chargeBytes(this.platform, shape);
    this.capacity(charged);
    const provisional = this.record(
      runtime,
      label,
      shape,
      shapeBytes(shape),
      charged,
      label === "memory-group" ? "pooled" : "runtime",
    );
    let constructed = false;
    try {
      const value = create();
      constructed = true;
      const buffer = value instanceof WebAssembly.Memory ? value.buffer : value;
      if (!(buffer instanceof SharedArrayBuffer)) throw new TypeError("shared backing required");
      this.holders.delete(provisional.id);
      this.record(
        runtime,
        label,
        shape,
        shapeBytes(shape),
        charged,
        provisional.scope,
        buffer,
        value instanceof WebAssembly.Memory ? value : undefined,
      );
      return value;
    } catch (error) {
      if (constructed) {
        if (this.holders.has(provisional.id)) provisional.state = ChargeState.Debt;
        throw error;
      }
      this.holders.delete(provisional.id);
      if (!(error instanceof RangeError)) throw error;
      if (charged === 0)
        throw new SharedMemoryAdmissionError({
          kind: SharedMemoryRefusalKind.UNCOUNTED_PLATFORM,
          label,
          requestedBytes: bytes(shapeBytes(shape)),
          cause: error,
        });
      this.contradiction(label, shapeBytes(shape));
      throw new SharedMemoryAdmissionError({
        kind: SharedMemoryRefusalKind.PLATFORM,
        label,
        cause: error,
      });
    }
  }
  private group(
    runtime: symbol,
    idle: Map<string, GroupBacking[]>,
    shape: GroupMemoryShape,
    headroom: Headroom | null,
  ): GroupBacking {
    const previous = idle.get(shapeKey(shape))?.pop();
    if (previous) {
      this.release(headroom);
      // Fixed initial memory is fully guest-addressable, including ungranted pages.
      new Uint8Array(previous.memory.buffer).fill(0);
      const holder = this.values.get(previous.memory);
      if (holder) holder.state = ChargeState.Live;
      return previous;
    }
    const memory = this.construct(runtime, "memory-group", shape, headroom, () =>
      this.allocations.memory(shape),
    );
    return shape.kind === "fixed"
      ? { kind: "fixed", memory, pages: shape.pages, exposed: false }
      : { kind: "growable", memory, maximumPages: shape.maximumPages, exposed: false };
  }
  private retireGroup(
    idle: Map<string, GroupBacking[]>,
    backing: GroupBacking,
    unmapped: boolean,
  ): void {
    const holder = this.values.get(backing.memory);
    if (!holder) return;
    // Pool reuse keeps it: a later group's proofs say nothing about this one's Workers.
    if (!unmapped) holder.unproven = true;
    if (holder.state !== ChargeState.Live) return;
    if (backing.kind !== "fixed" || backing.exposed) {
      holder.state = ChargeState.AwaitingCollection;
      return;
    }
    holder.state = ChargeState.Idle;
    const key = shapeKey(backing);
    const pool = idle.get(key) ?? [];
    pool.push(backing);
    idle.set(key, pool);
  }
  private exposeGroup(backing: GroupBacking, buffer: SharedArrayBuffer): void {
    backing.exposed = true;
    const holder = this.values.get(backing.memory);
    if (!holder || this.exposedWrappers.has(buffer)) return;
    holder.exposed = true;
    this.exposedWrappers.add(buffer);
    this.registerReceipt(holder, buffer);
  }
  private debt(value: object): void {
    const holder = this.values.get(value);
    if (holder) holder.state = ChargeState.Debt;
  }
  private validatePlan(plan: ProcessPlan): void {
    if (plan.guest.kind === "undeclared" && this.effectiveBudget() !== null)
      throw new SharedMemoryAdmissionError({
        kind: SharedMemoryRefusalKind.CONFIGURATION,
        configuration: "undeclared-module-memory",
      });
    const group =
      typeof plan.group === "object" ? chargeBytes(this.platform, plan.group.create) : 0;
    this.capacity(
      guestBytes(this.platform, plan.guest) +
        group +
        (plan.controls ? this.controlCharge(CONTROL_GRANT_BYTES + CONTROL_GRANT_STATE_BYTES) : 0),
    );
  }
  private admit(runtime: symbol, plan: ProcessPlan): Ticket {
    const alias = this.validateSharedAlias(runtime, plan);
    this.validatePlan(plan);
    const amount = guestBytes(this.platform, plan.guest);
    const guest =
      plan.guest.kind === "declared"
        ? this.record(
            runtime,
            "guest-memory",
            { kind: "guest", memories: plan.guest.memories },
            declaredGuestBytes(plan.guest),
            amount,
            "worker",
          )
        : undefined;
    const group = typeof plan.group === "object" ? this.headroom(runtime, plan.group.create) : null;
    const stopUnmaps = plan.group === GroupPlan.NONE;
    let control: ReturnType<SharedMemoryLedger["controlGrant"]>;
    try {
      control = this.controlGrant(runtime, plan.controls, stopUnmaps);
    } catch (error) {
      this.release(group);
      if (guest) this.holders.delete(guest.id);
      throw error;
    }
    let phase: Exclude<AliasAdmission, typeof AliasAdmission.Unclaimed> = AliasAdmission.Admitted;
    let graphics: GraphicsControlRetention | undefined;
    const release = () => this.release(group);
    const launched: LaunchedTicket = {
      controlAllocated: (buffer) => control.receipt(buffer),
      stopped: (unmapped = true) => {
        if (phase !== AliasAdmission.Launched) return;
        if (alias && !alias.physicalStop) throw new Error("Shared alias requires physical stop");
        phase = AliasAdmission.Settled;
        release();
        if (guest && (!stopUnmaps || unmapped)) this.holders.delete(guest.id);
        else if (guest) {
          guest.unproven = true;
          guest.state = ChargeState.Debt;
        }
        control.stopped(unmapped);
      },
      failed: () => {
        if (phase !== AliasAdmission.Launched) return;
        phase = AliasAdmission.Settled;
        release();
        if (alias) this.sharedGuests.fail(alias);
        if (guest) {
          guest.unproven = true;
          guest.state = ChargeState.Debt;
        }
        control.failed();
      },
    };
    if (alias) alias.admission = AliasAdmission.Admitted;
    return {
      retainControlsForGraphics: () => {
        if (graphics) return graphics;
        if (phase === AliasAdmission.Settled)
          throw new Error("Graphics retention must precede exposure");
        return (graphics = control.retain());
      },
      control: control.grant,
      group,
      abort: () => {
        if (phase !== AliasAdmission.Admitted) return;
        phase = AliasAdmission.Settled;
        release();
        if (guest) this.holders.delete(guest.id);
        control.stopped(true);
        if (alias) {
          alias.admission = AliasAdmission.Settled;
          alias.phase = AliasPhase.Aborted;
        }
      },
      launched: () => {
        if (phase === AliasAdmission.Admitted) {
          phase = AliasAdmission.Launched;
          this.sharedGuests.bindTicket(alias, launched);
          release();
        }
        return launched;
      },
    };
  }
  private controlCharge(length: number): number {
    return this.platform.kind === "bounded" &&
      !this.platform.counts.fixedBuffer &&
      !this.platform.counts.privateMemory
      ? 0
      : length;
  }
  private controlGrant(runtime: symbol, enabled: boolean, stopUnmaps: boolean) {
    const counted = this.controlCharge(1) !== 0;
    const charge = (length: number) => (counted ? length : 0);
    let retention: GraphicsControlRetention | undefined;
    let receiptsStarted = false;
    const retain = () => {
      if (!retention && receiptsStarted)
        throw new Error("Graphics enrollment must precede allocation receipts");
      if (!enabled) throw new Error("Graphics launch needs control accounting");
      retention ??= issueGraphicsRetention();
      return retention;
    };
    if (!enabled || this.effectiveBudget() === null)
      return {
        retain,
        grant: { kind: "unbounded" as const },
        stopped() {},
        failed() {},
        receipt: (buffer: SharedArrayBuffer) => {
          if (!enabled) return;
          receiptsStarted = true;
          const existing = this.values.get(buffer);
          if (existing) {
            if (retention) existing.state = ChargeState.Debt;
            return;
          }
          this.record(
            runtime,
            "guest-control",
            { kind: "fixed-buffer", length: bytes(buffer.byteLength) },
            buffer.byteLength,
            charge(buffer.byteLength),
            "runtime",
            buffer,
            undefined,
            retention ? ChargeState.Debt : ChargeState.Live,
          );
        },
      };
    const shape: BufferShape = { kind: "fixed-buffer", length: bytes(CONTROL_GRANT_BYTES) };
    const stateShape: BufferShape = {
      kind: "fixed-buffer",
      length: bytes(CONTROL_GRANT_STATE_BYTES),
    };
    const holder = this.record(
      runtime,
      "guest-control",
      shape,
      CONTROL_GRANT_BYTES,
      charge(CONTROL_GRANT_BYTES),
      "worker",
    );
    let state: SharedArrayBuffer;
    try {
      state = this.construct(runtime, "control", stateShape, null, () =>
        this.allocations.buffer(stateShape),
      );
    } catch (error) {
      this.holders.delete(holder.id);
      throw error;
    }
    const grant: SharedControlGrant = { kind: "bounded", state, limit: CONTROL_GRANT_BYTES };
    const seen = new WeakSet<SharedArrayBuffer>();
    let settled = false;
    let received = 0;
    return {
      retain,
      grant,
      receipt: (buffer: SharedArrayBuffer) => {
        receiptsStarted = true;
        if (seen.has(buffer)) return;
        seen.add(buffer);
        received += buffer.byteLength;
        if (received > consumedControlBytes(grant))
          throw new TypeError("Control receipt exceeds charged allocations");
      },
      stopped: (unmapped: boolean) => {
        if (settled) return;
        settled = true;
        if (stopUnmaps && !unmapped) {
          // An unproven non-group Worker may still draw from its control grant and map its state.
          holder.unproven = true;
          holder.state = ChargeState.Debt;
          return;
        }
        this.holders.delete(holder.id);
        // The grant's state word went only to the stopped Worker. Without exit proof (a memory
        // group member), its Worker may still map the word.
        if (stopUnmaps && unmapped) this.releaseProven(state, runtime, "control");
        const consumed = consumedControlBytes(grant);
        if (!consumed) return;
        const debt = this.record(
          runtime,
          "guest-control",
          { kind: "fixed-buffer", length: bytes(consumed) },
          consumed,
          charge(consumed),
          "worker",
        );
        debt.state = ChargeState.Debt;
      },
      failed: () => {
        settled = true;
        holder.unproven = true;
        holder.state = ChargeState.Debt;
      },
    };
  }
  private registerReceipt(holder: Holder, target: object): void {
    if (!Number.isSafeInteger(this.next)) throw new RangeError("Reservation identity exhausted");
    const id = this.next++;
    holder.receipts++;
    this.weakReceipts.set(id, holder);
    try {
      this.finalizer.register(target, id);
    } catch (error) {
      holder.state = ChargeState.Debt;
      throw error;
    }
  }
  private validateSharedAlias(
    runtime: symbol,
    plan: ProcessPlan,
  ): SharedGuestAliasRecord | undefined {
    if (!this.runtimes.has(runtime)) throw new Error("Reservation runtime is disposed");
    if (!claimsSharedAlias(plan)) return;
    const alias = this.sharedGuests.reservedAlias(runtime, plan);
    // The service and every image hold their own filesystem connection; a thread-route guest
    // reaches the filesystem only through its service.
    const connects = alias.role.kind !== "guest";
    if (!plan.controls || plan.group !== GroupPlan.NONE || plan.connection !== connects)
      throw new TypeError(
        "Shared guest Workers require independent controls, and a connection unless a thread-route guest",
      );
    return alias;
  }
  /**
   * The runtime calls this only after every Worker it started is physically stopped and its
   * filesystem stopped, so a charge returns now when its backing is provably unmapped and
   * unreachable, the way process exit unaccounts an address space at once. See `refundable`.
   * Everything else waits for its own proof: an exit receipt, a release or finalization.
   */
  private disposeRuntime(runtime: symbol): void {
    this.runtimes.delete(runtime);
    this.sharedGuests.disposeRuntime(runtime);
    const owned = Array.from(this.holders.values()).filter(
      (holder) => holder.runtime === runtime && holder.scope !== "shared-guest",
    );
    // A group not retired, or one whose stop failed, may still have a member whose native exit
    // is unproven (WebKit can keep a terminated Worker parked). That Worker may still map
    // anything the runtime posted to it.
    const unprovenGroup = owned.some(
      (holder) =>
        holder.label === "memory-group" &&
        (holder.state === ChargeState.Live || holder.state === ChargeState.Debt || holder.unproven),
    );
    for (const holder of owned) {
      if (holder.state === ChargeState.Debt) continue;
      if (holder.scope === "worker") holder.state = ChargeState.Debt;
      else if (refundable(holder, unprovenGroup)) this.releaseOwned(holder);
      else holder.state = ChargeState.AwaitingCollection;
    }
  }
  /** An exact runtime's later unmapping proof can retire its charge after ledger disposal. */
  private releaseProven(buffer: SharedArrayBuffer, runtime?: symbol, label?: HolderLabel): void {
    const holder = this.values.get(buffer);
    if (holder) this.releaseHolder(holder, runtime, label);
  }
  private bufferCharge(
    runtime: symbol,
    label: RuntimeBufferLabel,
    buffer: SharedArrayBuffer,
  ): BufferCharge | undefined {
    const holder = this.values.get(buffer);
    if (!holder || holder.runtime !== runtime || holder.label !== label) return undefined;
    const holders = this.holders;
    return {
      get charged() {
        return holders.get(holder.id) === holder;
      },
      expose: () => void (holder.exposed = true),
      defer: () => void (holder.deferred = true),
      undefer: () => {
        if (holders.get(holder.id) !== holder) return;
        holder.deferred = false;
        if (!holder.receipts && holder.state !== ChargeState.Debt && !holder.unproven)
          holders.delete(holder.id);
      },
      unproven: () => {
        if (holders.get(holder.id) !== holder) return;
        holder.unproven = true;
        holder.exposed = true;
        holder.deferred = false;
        holder.state = ChargeState.Debt;
      },
      release: () => this.releaseHolder(holder, runtime, label),
    };
  }
  private releaseHolder(holder: Holder, runtime?: symbol, label?: HolderLabel): void {
    if (holder.exposed || holder.unproven || this.holders.get(holder.id) !== holder) return;
    if (runtime !== undefined && holder.runtime !== runtime) return;
    if (label !== undefined && holder.label !== label) return;
    const awaitingProof = runtime !== undefined && holder.state === ChargeState.AwaitingCollection;
    if (holder.state !== ChargeState.Live && !awaitingProof) return;
    holder.deferred = false;
    this.releaseOwned(holder);
  }
  private releaseOwned(holder: Holder): void {
    this.holders.delete(holder.id);
    holder.state = ChargeState.AwaitingCollection;
    // Only page-constructed backing can outlive the release; a promise or headroom has none.
    if (holder.receipts && (holder.value || holder.memory)) this.uncollected.add(holder);
  }
  private uncollectedBytes(): number {
    let total = 0;
    for (const holder of this.uncollected) total += holder.chargedBytes;
    return total;
  }
  private contradiction(label: HolderLabel, requestedBytes: number): void {
    const budget = this.effectiveBudget();
    // An uncapped unbounded page records nothing: one refused oversized request, such as a
    // 4 GiB growable group, must not cap every later allocation.
    if (budget === null) return;
    // Backing the engine has not reclaimed yet still occupies it, so it counts toward the cap:
    // once collected, its bytes return below the cap instead of being lost to it.
    const totalChargedBytesAfterRefund = this.total() + this.uncollectedBytes();
    this.ceiling = Math.min(budget, totalChargedBytesAfterRefund);
    this.contradictions.push(
      Object.freeze({ label, requestedBytes, totalChargedBytesAfterRefund }),
    );
  }
}
const pageLedgerKey = Symbol.for("waffle.shared-memory.ledger");
const host = globalThis as typeof globalThis & { [pageLedgerKey]?: SharedMemoryLedger };
export function pageSharedMemoryLedger(platform: SharedMemoryPlatform): SharedMemoryLedger {
  validatePlatform(platform);
  return (host[pageLedgerKey] ??= new SharedMemoryLedger(platform));
}
