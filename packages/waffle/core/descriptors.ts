import type { StreamReceive } from "./sock-flags.js";
import {
  arrayAppend,
  arraySort,
  createAggregateError,
  descriptor,
  ErrorConstructor,
  numberIsInteger,
  objectHasOwn,
  MapConstructor,
  mapGet,
  mapSet,
  mapHas,
  mapDelete,
  mapSize,
  mapForEach,
} from "../proc/intrinsics/core.ts";
import { DeviceEndpoint, type DeviceEndpointValue, SlotKind } from "./slot-kind.js";
import {
  FilesystemError,
  type DescriptorControl,
  type FileHandle,
  type FileStat,
  type GrantRightCheck,
  type KernelBinding,
  type KernelEndpoint,
  type SlotCacheSnapshot,
  type SlotGrantView,
} from "./filesystem.js";
import { EBADF, EMFILE, ENFILE, ESTALE } from "./control/errno.js";
import { NodeKinds } from "./node-kinds.js";
import { SLOT_CLOSED } from "./slot-closed.js";

export interface Readiness {
  readable: boolean;
  writable: boolean;
  hangup: boolean;
  nbytes?: number;
  error?: number;
}
export interface VirtualFileState {
  readonly ino: number;
  readonly machineId: string;
  readonly data: Uint8Array;
  offset: number;
}
/** Pipe and terminal services supply I/O and level-triggered readiness, never guest pointers.
 * I/O returns a byte count or negative WASI errno. Preview1 adapters may block inside read/write.
 */
export interface Stream {
  kind: "pipe" | "terminal" | "device" | "socket";
  device?: "null" | "machine-id";
  /** Present on read-only virtual regular files backed by a Stream (such as `/etc/machine-id`). */
  readonly virtualFile?: VirtualFileState;
  /** Supported fdflags share open-description state across duplication and endpoint transfer. */
  fdflags?: number;
  read(chunks: readonly Uint8Array[]): number;
  write(chunks: readonly Uint8Array[]): number;
  /** Explicit immediate operations for async guests; never fall back to blocking preview1 I/O. */
  tryRead?(chunks: readonly Uint8Array[]): number;
  tryWrite?(chunks: readonly Uint8Array[]): number;
  readiness(): Readiness;
  /** Optional cleanup hook called when a poll loop finishes observing this stream. */
  unwatchReadiness?(): void;
  /** Shared sequence incremented and notified after readiness changes. */
  readonly notification?: Int32Array;
  /** Optional shared wake registration for poll loops waiting on a different word (e.g. directory wake or thread park). */
  registerWake?(wake: Int32Array): (() => void) | void;
  /** `sock_recv` with WASI riflags: the bytes copied and truncation, or a negative errno. */
  recv?(chunks: readonly Uint8Array[], riflags: number): StreamReceive | number;
  shutdown?(how: number): number;
  /** Listener-only operation. Returns a new owned socket or negative WASI errno. */
  accept?(flags: number): Stream | number;
  /** WASI filetype of a socket stream; `SOCKET_STREAM` when absent. */
  filetype?(): number;
  /** Optional live metadata for character-device streams (matches devfs stat). */
  stat?(): FileStat;
  /** Optional best-effort controlling-terminal acquisition after descriptor install succeeds. */
  acquireControllingTty?(): void;
  /** Optional local teardown when exiting fork child mode after owner-side hold release. */
  discardForkChild?(): void;
  close?(): void;
  /** Present on kernel-backed streams (such as sockets) owned by the fs-kernel slot table. */
  readonly kernelHandle?: FileHandle;
  /** Preview 1 launch sockets return documented `EPIPE` rather than raising `SIGPIPE`. */
  readonly suppressSigpipe?: boolean;
  /** Return a per-binding view bound to `handle` while sharing the underlying stream transport. */
  withHandle?(handle: FileHandle): Stream;
  /** A process gets independent capabilities; dup within one process keeps its description. */
  forProcess?(pid: number): Stream;
  /** Freeze shared I/O before releasing references or requesting physical termination. */
  revoke?(): void;
  /** The kernel slot this stream is installed as; a host-backed device when absent. */
  readonly kernelEndpoint?: KernelEndpoint;
}

export { DeviceEndpoint };

/** The endpoint slot of a device kind. */
export function deviceEndpoint(device: DeviceEndpointValue): KernelEndpoint {
  return { slotKind: SlotKind.DEVICE, endpointId: device, secondary: false };
}

/** Host streams are callbacks in the realm that made them; the kernel marks their slots relay. */
const HOST_STREAM_ENDPOINT = deviceEndpoint(DeviceEndpoint.HOST_STREAM);
export type Resource =
  | { kind: "file"; handle: FileHandle; append: boolean; fdflags?: number }
  | { kind: "directory"; handle: FileHandle }
  | Stream;

export function describeResource(resource: Resource, release?: () => void): OpenDescription {
  return new OpenDescription(
    resource,
    release ??
      (resource.kind !== NodeKinds.FILE && resource.kind !== NodeKinds.DIRECTORY
        ? () => resource.close?.()
        : undefined),
  );
}

/** POSIX open description: offset, flags and lifetime shared by all descriptor references. */
export class OpenDescription {
  private count = 0;
  get references(): number {
    return this.count;
  }
  private released = false;
  constructor(
    public readonly resource: Resource,
    private readonly release?: () => void,
  ) {}
  retain(): void {
    if (this.released) throw new ErrorConstructor("open description is closed");
    this.count++;
  }
  drop(): void {
    if (this.count === 0) throw new ErrorConstructor("open description has no references");
    if (--this.count === 0) {
      this.released = true;
      this.release?.();
    }
  }
}
export interface Descriptor {
  description: OpenDescription;
  readonly resource: Resource;
  rightsBase: bigint;
  rightsInheriting: bigint;
  preopen?: string;
}
/** A WASI right an operation on `entry` was checked for (with `anyOf`, any one of its bits). */
export interface DescriptorRightCheck {
  readonly entry: Descriptor;
  readonly right: bigint;
  readonly anyOf?: boolean;
}
/** The rights `pipe()` grants its two ends; both ends share one close-on-exec flag. */
export interface PipeRights {
  readonly readBase: bigint;
  readonly writeBase: bigint;
  readonly cloexec?: boolean;
}
/** Per-binding attributes a new descriptor starts with. */
export interface DescriptorRights {
  rightsBase: bigint;
  rightsInheriting: bigint;
  preopen?: string;
  /** Close-on-exec: spawn and exec drop a binding whose parent descriptor has it set. */
  cloexec?: boolean;
}
/** A table entry. Internal slot-cache metadata and close-on-exec are own data properties on every
 * binding, and only the table reads or writes them, so no inherited accessor ever receives a
 * binding as its receiver. A kernel-backed binding's rights, preopen name and close-on-exec are a
 * cache of its slot's kernel grant, exact for slot generation `slotGen` only. */
interface Binding extends Descriptor {
  resource: Resource;
  cloexec: boolean;
  tableId: number;
  kernelFd: number | undefined;
  ownsHandle: boolean;
  handleReleased: boolean;
  slotGen: number | undefined;
  slotDescId: number | undefined;
  slotIncarnation: number | undefined;
  slotKind: number | undefined;
  endpointId: number | undefined;
  slotAccess: number | undefined;
  /** The handle of a stream's endpoint slot; files, directories and kernel sockets use their own. */
  slotHandle: FileHandle | undefined;
  /** The stream `slotHandle` was bound for; a copy that swaps its stream loses the slot. */
  slotStream: Resource | undefined;
}
/** `slotGen` value that forces the next use to refetch the slot's grant. */
const GRANT_STALE = -1;
/** An own data property's value; never runs an inherited or own accessor. An accessor
 * descriptor has no own `value`, so it reads as absent rather than from the prototype chain. */
function ownValue(object: object, key: string): unknown {
  const property = descriptor(object, key);
  if (property === undefined || !objectHasOwn(property, "value")) return undefined;
  return property.value;
}
/** Return the kernel fd bound to `entry` by its owning `DescriptorTable`, if any. */
export function descriptorKernelFd(entry: Descriptor): number | undefined {
  const fd = ownValue(entry, "kernelFd");
  return typeof fd === "number" ? fd : undefined;
}
/** Whether `entry` is a socket the network kernel serves, rather than a host-relayed stream. */
export function isKernelSocket(entry: Descriptor): boolean {
  return entry.resource.kind === "socket" && entry.resource.kernelHandle !== undefined;
}
/** Return the cached kernel slot access mask for `entry`, if any. */
export function descriptorSlotAccess(entry: Descriptor): number | undefined {
  const access = ownValue(entry, "slotAccess");
  return typeof access === "number" ? access : undefined;
}
/** Return the cached kernel slot incarnation for `entry`, if any. */
export function descriptorSlotIncarnation(entry: Descriptor): number | undefined {
  const inc = ownValue(entry, "slotIncarnation");
  return typeof inc === "number" ? inc : undefined;
}
/** Return the cached kernel description id (`descId`) for `entry`, if any. */
export function descriptorSlotDescId(entry: Descriptor): number | undefined {
  const descId = ownValue(entry, "slotDescId");
  return typeof descId === "number" ? descId : undefined;
}
function resourceHandle(resource: Resource): FileHandle | undefined {
  if (resource.kind === NodeKinds.FILE || resource.kind === NodeKinds.DIRECTORY)
    return resource.handle;
  return resource.kernelHandle;
}
/** The kernel handle behind `entry`: its resource's own, or its stream's endpoint slot. */
function descriptorHandle(entry: Descriptor): FileHandle | undefined {
  const own = resourceHandle(entry.resource);
  if (own !== undefined) return own;
  const slot = ownValue(entry, "slotHandle");
  if (typeof slot !== "number") return undefined;
  // A spread copy that swapped in another stream would otherwise carry this stream's slot.
  return ownValue(entry, "slotStream") === entry.resource ? slot : undefined;
}
function bindingHandle(entry: Binding): FileHandle | undefined {
  return resourceHandle(entry.resource) ?? entry.slotHandle;
}
function isStream(resource: Resource): resource is Stream {
  return resource.kind !== NodeKinds.FILE && resource.kind !== NodeKinds.DIRECTORY;
}
function resourceNodeKind(resource: Resource): "file" | "directory" | "socket" {
  if (resource.kind === NodeKinds.DIRECTORY) return "directory";
  if (resource.kind === NodeKinds.SOCKET) return "socket";
  return "file";
}
function resourceWithHandle(resource: Resource, handle: FileHandle): Resource {
  if (resource.kind === NodeKinds.FILE) {
    return { kind: NodeKinds.FILE, handle, append: resource.append, fdflags: resource.fdflags };
  }
  if (resource.kind === NodeKinds.DIRECTORY) return { kind: NodeKinds.DIRECTORY, handle };
  if (resource.withHandle) return resource.withHandle(handle);
  return resource;
}
interface ForkTableSnapshot {
  readonly entries: Map<number, Binding>;
  readonly boundHandles: Map<FileHandle, number>;
  readonly boundDescriptions: Map<OpenDescription, number>;
  readonly next: number;
}
let nextTableId = 1;
/** Whether `resource` is a pipe end the kernel installs in `INSTALL_PIPE`'s `secondary` role. */
function isPipeEnd(resource: Resource, secondary: boolean): boolean {
  if (!isStream(resource)) return false;
  const endpoint = resource.kernelEndpoint;
  return endpoint?.slotKind === SlotKind.PIPE && endpoint.secondary === secondary;
}
/**
 * The error a refused kernel bind throws. A full kernel table reads as a full descriptor table,
 * and a kernel out of pipe ids reaches the guest as ENFILE.
 */
function bindFailure(bound: number): Error {
  if (bound === -EMFILE) return new RangeError("descriptor table is full");
  if (bound === -ENFILE) return new FilesystemError(ENFILE, "kernel open file limit reached");
  return new ErrorConstructor(`kernel descriptor bind failed (${bound})`);
}
/** Successful runtime_proc fd results must also be nonnegative WASM i32 values. */
export const MAX_DESCRIPTOR = 0x7fffffff;
/**
 * Whether the grant the creating operation reported needs no narrowing call: it grants nothing the
 * binding asked to drop (narrowing would leave it as it is) and names the binding's preopen. A
 * stale report is safe: its generation no longer matches the slot.
 */
function grantWithinBinding(binding: Binding, grant: SlotGrantView): boolean {
  return (
    (grant.rightsBase & ~binding.rightsBase) === 0n &&
    (grant.rightsInheriting & ~binding.rightsInheriting) === 0n &&
    (binding.preopen === undefined || grant.preopen === binding.preopen)
  );
}

export class DescriptorTable {
  private entries = new MapConstructor<number, Binding>();
  private boundHandles = new MapConstructor<FileHandle, number>();
  private boundDescriptions = new MapConstructor<OpenDescription, number>();
  private next = 0;
  private cleanupFailures: unknown[] = [];
  readonly #tableId = nextTableId++;
  readonly #forkStack: ForkTableSnapshot[] = [];
  #control?: DescriptorControl;
  /** Handles a bulk close releases together, in one kernel call, once it finishes. */
  #pendingReleases: FileHandle[] | undefined;
  #onClose?: (entry: Descriptor) => void;
  /** True while executing inside a Phase 1 fork child descriptor layer. */
  get inForkChild(): boolean {
    return this.#forkStack.length > 0;
  }
  /** Attach the kernel descriptor-control bridge for slot-cache validation and fd control. */
  attachKernelControl(control: DescriptorControl | undefined): void {
    // Kernel slot installs and closes are synchronous lane calls, so they need a realm that blocks.
    if (control && !control.canBlock()) {
      throw new ErrorConstructor(
        "a kernel-attached descriptor table needs a realm that can block, such as a Worker; " +
          "this realm cannot call Atomics.wait",
      );
    }
    this.#control = control;
    if (!control) return;
    mapForEach(this.entries, (entry) => {
      if (entry.kernelFd !== undefined) return;
      const bound = this.#bindKernelSlot(entry, false, false);
      if (bound < 0) throw bindFailure(bound);
      const handle = bindingHandle(entry);
      if (entry.kernelFd !== undefined && handle !== undefined) {
        this.#trackHandle(handle);
      }
    });
  }
  /** Inherit a parent table's kernel descriptor control when this table has none attached yet. */
  shareKernelControl(parent: DescriptorTable): void {
    if (!this.#control && parent.#control) this.attachKernelControl(parent.#control);
  }
  /**
   * Enter Phase 1 fork child mode after the fs kernel has rewritten the borrowed slot table in
   * place: save the parent table untouched and clone a child table bound to the child slots via
   * dedicated child `FileHandle`s (I7). Atomically verifies each child slot carries the exact
   * parent grant incarnation snapshotted by `cloneForFork` and never escalates cached access bits.
   */
  enterForkChild(): void {
    const parentSnapshot: ForkTableSnapshot = {
      entries: this.entries,
      boundHandles: this.boundHandles,
      boundDescriptions: this.boundDescriptions,
      next: this.next,
    };
    arrayAppend(this.#forkStack, parentSnapshot);
    const childEntries = new MapConstructor<number, Binding>();
    const childHandles = new MapConstructor<FileHandle, number>();
    const childDescriptions = new MapConstructor<OpenDescription, number>();
    this.entries = childEntries;
    this.boundHandles = childHandles;
    this.boundDescriptions = childDescriptions;
    const control = this.#control;
    mapForEach(parentSnapshot.entries, (parentEntry, fd) => {
      const childBinding = this.#binding(parentEntry.description, {
        rightsBase: parentEntry.rightsBase,
        rightsInheriting: parentEntry.rightsInheriting,
        preopen: parentEntry.preopen,
        cloexec: parentEntry.cloexec,
      });
      childBinding.resource = parentEntry.resource;
      if (control?.adoptKernelFd && parentEntry.kernelFd !== undefined) {
        const adopted = control.adoptKernelFd(
          parentEntry.kernelFd,
          resourceNodeKind(parentEntry.resource),
        );
        if (!this.#matchesForkParentGrant(parentEntry, adopted.snapshot)) {
          control.discardHandle?.(adopted.handle);
          return;
        }
        if (this.#applyKernelBinding(childBinding, adopted, true) < 0) {
          control.discardHandle?.(adopted.handle);
          return;
        }
      }
      childBinding.description.retain();
      this.#publish(fd, childBinding);
    });
    this.next = parentSnapshot.next;
  }
  #matchesForkParentGrant(parentEntry: Binding, childSnap: SlotCacheSnapshot | undefined): boolean {
    if (!childSnap) return false;
    if (
      parentEntry.slotIncarnation !== undefined &&
      parentEntry.slotIncarnation !== 0 &&
      childSnap.slotIncarnation !== parentEntry.slotIncarnation
    ) {
      return false;
    }
    if (parentEntry.slotDescId !== undefined && childSnap.descId !== parentEntry.slotDescId) {
      return false;
    }
    if (
      parentEntry.slotKind !== undefined &&
      childSnap.slotKind !== undefined &&
      childSnap.slotKind !== parentEntry.slotKind
    ) {
      return false;
    }
    if (
      parentEntry.endpointId !== undefined &&
      childSnap.endpointId !== undefined &&
      childSnap.endpointId !== parentEntry.endpointId
    ) {
      return false;
    }
    if (
      parentEntry.slotAccess !== undefined &&
      (childSnap.access & parentEntry.slotAccess) !== childSnap.access
    ) {
      return false;
    }
    return true;
  }
  /**
   * Exit Phase 1 fork child mode after the fs kernel has re-hydrated the parent's slot table:
   * discard child-local handles without closing parent slots, restore the parent table, and
   * re-sync parent bindings against the re-hydrated slot table (I7).
   */
  exitForkChild(): void {
    const depth = this.#forkStack.length;
    if (depth === 0) return;
    const parentSnapshot = this.#forkStack[depth - 1]!;
    this.#forkStack.length = depth - 1;
    const childEntries = this.entries;
    const control = this.#control;
    mapForEach(childEntries, (entry) => {
      const handle = bindingHandle(entry);
      if (control?.discardHandle && entry.kernelFd !== undefined && handle !== undefined) {
        entry.handleReleased = true;
        entry.ownsHandle = false;
        control.discardHandle(handle);
      }
      if (
        !mapHas(parentSnapshot.boundDescriptions, entry.description) &&
        entry.resource.kind !== NodeKinds.FILE &&
        entry.resource.kind !== NodeKinds.DIRECTORY &&
        entry.resource.discardForkChild
      ) {
        entry.resource.discardForkChild();
      }
      entry.description.drop();
    });
    this.entries = parentSnapshot.entries;
    this.boundHandles = parentSnapshot.boundHandles;
    this.boundDescriptions = parentSnapshot.boundDescriptions;
    this.next = parentSnapshot.next;
    const fds: number[] = [];
    mapForEach(this.entries, (entry, fd) => {
      // Flush local (fd, slotGen) endpoint cache before re-validating against re-hydrated parent slots.
      if (entry.slotGen !== undefined) entry.slotGen = -1;
      arrayAppend(fds, fd);
    });
    for (let i = 0; i < fds.length; i++) {
      this.#validate(fds[i]!);
    }
  }
  /** Host-internal hook invoked before dropping a closed descriptor's open description. */
  setOnClose(callback: ((entry: Descriptor) => void) | undefined): void {
    this.#onClose = callback;
  }
  /** Deliver a failed transferred-resource release to this table's teardown owner once. */
  recordCleanupFailure(error: unknown): void {
    arrayAppend(this.cleanupFailures, error);
  }
  /** Hold `entry`'s open description and kernel handle alive across transactional replacement. */
  holdBinding(entry: Descriptor): () => void {
    const description = entry.description;
    description.retain();
    const control = this.#control;
    const handle = descriptorHandle(entry);
    const heldHandle =
      control &&
      ownValue(entry, "tableId") === this.#tableId &&
      descriptorKernelFd(entry) !== undefined &&
      handle !== undefined
        ? handle
        : undefined;
    if (heldHandle !== undefined) control!.retainHandle(heldHandle);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const errors: unknown[] = [];
      if (heldHandle !== undefined) {
        try {
          control!.releaseHandle(heldHandle);
        } catch (error) {
          arrayAppend(errors, error);
        }
      }
      try {
        description.drop();
      } catch (error) {
        arrayAppend(errors, error);
      }
      if (errors.length === 1) throw errors[0];
      if (errors.length > 1) throw createAggregateError(errors, "descriptor hold release failed");
    };
  }
  get(fd: number): Descriptor | undefined {
    return this.#validate(fd);
  }
  /** Publish a direct-plane hazard-pointer pin for `fd`'s underlying kernel slot, if backed. */
  pinSlot(fd: number, requiredAccess = 0): SlotCacheSnapshot | undefined {
    const entry = this.#validate(fd);
    if (!entry || entry.kernelFd === undefined) return undefined;
    const handle = bindingHandle(entry);
    if (handle === undefined) return undefined;
    return this.#control?.pinSlot?.(handle, requiredAccess);
  }
  /** Clear this lane's active direct-plane hazard-pointer pin. */
  unpinSlot(): void {
    this.#control?.unpinSlot?.();
  }
  #trackHandle(handle: FileHandle): void {
    mapSet(this.boundHandles, handle, (mapGet(this.boundHandles, handle) ?? 0) + 1);
  }
  #trackDescription(description: OpenDescription): void {
    mapSet(
      this.boundDescriptions,
      description,
      (mapGet(this.boundDescriptions, description) ?? 0) + 1,
    );
  }
  #untrackBinding(entry: Binding): void {
    const descCount = mapGet(this.boundDescriptions, entry.description) ?? 0;
    if (descCount <= 1) mapDelete(this.boundDescriptions, entry.description);
    else mapSet(this.boundDescriptions, entry.description, descCount - 1);
    const handle = bindingHandle(entry);
    if (entry.kernelFd === undefined || handle === undefined) return;
    const count = mapGet(this.boundHandles, handle) ?? 0;
    if (count <= 1) mapDelete(this.boundHandles, handle);
    else mapSet(this.boundHandles, handle, count - 1);
  }
  #hasBoundHandle(handle: FileHandle): boolean {
    return (mapGet(this.boundHandles, handle) ?? 0) > 0;
  }
  #hasSiblingInTable(description: OpenDescription): boolean {
    return (mapGet(this.boundDescriptions, description) ?? 0) > 0;
  }
  /** Record the slot identity a binding is bound to; its grant cache starts stale. */
  #syncSnapshot(binding: Binding, snapshot: SlotCacheSnapshot | undefined): void {
    if (!snapshot) {
      binding.slotGen = undefined;
      binding.slotDescId = undefined;
      binding.slotIncarnation = undefined;
      binding.slotKind = undefined;
      binding.endpointId = undefined;
      binding.slotAccess = undefined;
      return;
    }
    binding.slotGen = GRANT_STALE;
    binding.slotDescId = snapshot.descId;
    binding.slotIncarnation = snapshot.slotIncarnation;
    binding.slotKind = snapshot.slotKind;
    binding.endpointId = snapshot.endpointId;
    binding.slotAccess = snapshot.access;
  }
  /** Take the kernel's exact grant as this binding's rights, close-on-exec and preopen name. */
  #applyGrant(binding: Binding, grant: SlotGrantView): void {
    binding.slotGen = grant.generation;
    binding.rightsBase = grant.rightsBase;
    binding.rightsInheriting = grant.rightsInheriting;
    binding.preopen = grant.preopen;
    binding.cloexec = grant.cloexec;
    binding.slotAccess = grant.access;
  }
  /**
   * Bind `binding` to a kernel slot and ask the kernel to narrow the slot's grant to the rights
   * the binding was created with; the kernel's answer becomes the binding's exact grant. Returns
   * 0, or a negative WASI errno when the kernel refuses.
   */
  #applyKernelBinding(binding: Binding, info: KernelBinding, ownsHandle: boolean): number {
    const currentHandle = resourceHandle(binding.resource);
    if (currentHandle === undefined) {
      binding.slotHandle = info.handle;
      binding.slotStream = binding.resource;
    } else if (currentHandle !== info.handle) {
      binding.resource = resourceWithHandle(binding.resource, info.handle);
    }
    binding.kernelFd = info.kernelFd;
    binding.ownsHandle = ownsHandle;
    binding.handleReleased = false;
    this.#syncSnapshot(binding, info.snapshot);
    if (!this.#control || !info.snapshot) return 0;
    if (info.grant && grantWithinBinding(binding, info.grant)) {
      this.#applyGrant(binding, info.grant);
      return 0;
    }
    const preopen = binding.preopen;
    const grant = this.#control.narrowGrant(
      info.handle,
      binding.rightsBase,
      binding.rightsInheriting,
      preopen === undefined ? undefined : { preopen },
    );
    if (typeof grant === "number") return grant;
    this.#applyGrant(binding, grant);
    return 0;
  }
  /**
   * Refresh a binding's grant cache when its slot generation moved: every grant change bumps the
   * generation, so a matching generation means the cache is the kernel's exact grant. Returns
   * false when the slot no longer holds this binding's grant.
   */
  #applySlotSnapshot(entry: Binding, status: SlotCacheSnapshot): boolean {
    if (status.generation === entry.slotGen) return true;
    const handle = bindingHandle(entry);
    if (handle === undefined || !this.#control) return true;
    if (this.#adoptFlagStep(entry, handle) && status.generation === entry.slotGen) return true;
    const grant = this.#control.describeGrant(handle);
    if (typeof grant === "number") return false;
    if (entry.slotIncarnation !== undefined && grant.slotIncarnation !== entry.slotIncarnation) {
      return false;
    }
    this.#applyGrant(entry, grant);
    return true;
  }
  /**
   * Carry the grant cache across this handle's own latest flag change: a cache exact for the
   * generation just before the change is exact just after it, since the change touched no grant.
   */
  #adoptFlagStep(entry: Binding, handle: FileHandle): boolean {
    const step = this.#control?.flagStep(handle);
    if (!step || entry.slotGen !== step.before) return false;
    entry.slotGen = step.after;
    return true;
  }
  #isStaleSnapshot(entry: Binding, status: SlotCacheSnapshot): boolean {
    if (entry.slotDescId !== undefined && status.descId !== entry.slotDescId) return true;
    if (
      entry.slotKind !== undefined &&
      status.slotKind !== undefined &&
      status.slotKind !== entry.slotKind
    ) {
      return true;
    }
    if (
      entry.endpointId !== undefined &&
      status.endpointId !== undefined &&
      status.endpointId !== entry.endpointId
    ) {
      return true;
    }
    return (
      entry.slotIncarnation !== undefined &&
      entry.slotIncarnation !== 0 &&
      status.slotIncarnation !== entry.slotIncarnation
    );
  }
  #validate(fd: number): Binding | undefined {
    const entry = mapGet(this.entries, fd);
    if (!entry || !this.#control || entry.kernelFd === undefined) return entry;
    // An unchanged generation means an unchanged slot: the cached grant is still exact. Every slot
    // write moves the generation by 2, so it repeats only after 2^31 writes to one slot between
    // two uses. This path skips the lane-admission check `readSlot` makes; a revoked lane returns
    // the entry on both paths, so a change that evicts on revocation must change this path too.
    if (
      entry.slotGen !== undefined &&
      this.#control.slotGeneration(entry.kernelFd) === entry.slotGen
    ) {
      return entry;
    }
    const handle = bindingHandle(entry);
    if (handle === undefined) return entry;
    const status = this.#control.readSlot(handle);
    if (status === undefined) return entry;
    if (
      status === SLOT_CLOSED ||
      this.#isStaleSnapshot(entry, status) ||
      !this.#applySlotSnapshot(entry, status)
    ) {
      this.#evictStale(fd, entry);
      return undefined;
    }
    return entry;
  }
  #evictStale(fd: number, entry: Binding): void {
    mapDelete(this.entries, fd);
    if (fd < this.next) this.next = fd;
    this.#untrackBinding(entry);
    entry.slotGen = undefined;
    entry.slotDescId = undefined;
    entry.slotIncarnation = undefined;
    entry.slotKind = undefined;
    entry.endpointId = undefined;
    entry.slotAccess = undefined;
    this.#closeEntry(entry);
  }
  #ownHandleOf(source: Descriptor): FileHandle | undefined {
    if (ownValue(source, "tableId") !== this.#tableId) return undefined;
    if (descriptorKernelFd(source) === undefined) return undefined;
    return descriptorHandle(source);
  }
  #bindKernelSlot(
    binding: Binding,
    duplicate: boolean,
    retainExisting: boolean,
    srcHandle?: FileHandle,
    dupOptions?: {
      readonly expectedSrcIncarnation?: number;
      readonly attenuateWasiRights?: bigint;
    },
  ): number {
    const control = this.#control;
    if (!control) return 0;
    const handle = srcHandle ?? bindingHandle(binding) ?? this.#describedSlot(binding.description);
    const existing = handle === undefined ? undefined : control.inspectHandle(handle);
    if (!existing) return isStream(binding.resource) ? this.#installEndpoint(binding) : 0;
    if (duplicate || this.#hasBoundHandle(existing.handle)) {
      const duped = control.dupHandle(existing.handle, binding.cloexec, dupOptions);
      if (typeof duped === "number") return duped;
      return this.#bindOwned(binding, duped);
    }
    return this.#bindExisting(binding, existing, retainExisting);
  }
  /** Bind the kernel slot `existing` names itself, without duplicating it. */
  #bindExisting(binding: Binding, existing: KernelBinding, retainExisting: boolean): number {
    const control = this.#control!;
    const held = existing.handle;
    if (
      binding.resource.kind === NodeKinds.SOCKET &&
      !existing.snapshot &&
      control.readSlot(held) === SLOT_CLOSED
    ) {
      return -8;
    }
    if (retainExisting) control.retainHandle(held);
    if (binding.cloexec) {
      const err = control.setCloexec(held, true);
      if (err !== 0) {
        if (retainExisting) control.releaseHandle(held);
        return -err;
      }
    }
    const latest = binding.cloexec ? (control.inspectHandle(held) ?? existing) : existing;
    // A stream's endpoint slot handle has no other owner once its binding is gone.
    const owns = retainExisting || resourceHandle(binding.resource) === undefined;
    const granted = this.#applyKernelBinding(binding, latest, owns);
    if (granted < 0 && retainExisting) control.releaseHandle(held);
    return granted;
  }
  /** Install a stream without a kernel slot as a new endpoint slot carrying its exact grant. */
  #installEndpoint(binding: Binding): number {
    const stream = binding.resource as Stream;
    const info = this.#control!.installEndpoint(
      stream.kernelEndpoint ?? HOST_STREAM_ENDPOINT,
      { base: binding.rightsBase, inheriting: binding.rightsInheriting },
      binding.cloexec,
    );
    if (typeof info === "number") return info;
    return this.#bindOwned(binding, info);
  }
  /** An endpoint slot handle another binding of `description` in this table holds. */
  #describedSlot(description: OpenDescription): FileHandle | undefined {
    if (!this.#hasSiblingInTable(description)) return undefined;
    let found: FileHandle | undefined;
    mapForEach(this.entries, (entry) => {
      if (found === undefined && entry.description === description) found = entry.slotHandle;
    });
    return found;
  }
  /** Bind a kernel handle this binding owns; a refused grant releases the handle. */
  #bindOwned(binding: Binding, info: KernelBinding): number {
    const granted = this.#applyKernelBinding(binding, info, true);
    if (granted < 0) {
      binding.handleReleased = true;
      binding.ownsHandle = false;
      this.#control?.releaseHandle(info.handle);
    }
    return granted;
  }
  #releaseBindingHandle(entry: Binding, hasSibling: boolean): void {
    const handle = bindingHandle(entry);
    if (
      entry.handleReleased ||
      !this.#control ||
      entry.kernelFd === undefined ||
      handle === undefined
    ) {
      return;
    }
    if (!entry.ownsHandle && !hasSibling) return;
    entry.handleReleased = true;
    entry.ownsHandle = false;
    if (this.#pendingReleases) arrayAppend(this.#pendingReleases, handle);
    else this.#control.releaseHandle(handle);
  }
  /** Run a bulk close whose kernel slot releases go out as one batch when it finishes. */
  #batchReleases(run: () => void): void {
    const control = this.#control;
    if (!control || this.#pendingReleases) {
      run();
      return;
    }
    const pending: FileHandle[] = [];
    this.#pendingReleases = pending;
    try {
      run();
    } finally {
      this.#pendingReleases = undefined;
      if (pending.length > 0) control.releaseHandles(pending);
    }
  }
  /** Iterate raw table entries without slot eviction (for teardown/cleanup callers). */
  forEach(callback: (entry: Descriptor, fd: number) => void): void {
    mapForEach(this.entries, callback);
  }
  hasResource(resource: Resource): boolean {
    let found = false;
    mapForEach(this.entries, (entry) => {
      if (entry.resource === resource) found = true;
    });
    return found;
  }
  /**
   * Run `run` (an operation `entry` was checked for under WASI `right`) so the kernel checks the
   * right again against its slot's exact grant when each request starts.
   */
  withGrantRight<T>(entry: Descriptor, right: bigint, run: () => T): T {
    return this.withGrantRights([{ entry, right }], run);
  }
  /**
   * Run `run` (an operation checked for every right in `checks`) so the kernel checks each right
   * again against its descriptor's exact slot grant when each request starts.
   */
  withGrantRights<T>(checks: readonly DescriptorRightCheck[], run: () => T): T {
    const control = this.#control;
    if (!control) return run();
    let kernelChecks: readonly GrantRightCheck[] = [];
    for (let i = 0; i < checks.length; i++) {
      const { entry, right, anyOf } = checks[i]!;
      const handle = resourceHandle(entry.resource);
      if (handle === undefined || descriptorKernelFd(entry) === undefined) continue;
      kernelChecks = kernelChecks.concat({ handle, right, anyOf });
    }
    return kernelChecks.length === 0 ? run() : control.withGrantRights(kernelChecks, run);
  }
  /** The caller's live root capability, including any guest rights reductions. */
  rootPreopen(): Descriptor | undefined {
    const candidates: number[] = [];
    mapForEach(this.entries, (entry, fd) => {
      if (entry.preopen === "/" && entry.resource.kind === NodeKinds.DIRECTORY)
        arrayAppend(candidates, fd);
    });
    let root: Descriptor | undefined;
    for (let index = 0; index < candidates.length; index++) {
      const live = this.#validate(candidates[index]!);
      if (live && live.preopen === "/" && live.resource.kind === NodeKinds.DIRECTORY) root = live;
    }
    return root;
  }
  /** Open descriptor numbers in ascending order, excluding preopened directories. */
  inheritable(): number[] {
    const candidates: number[] = [];
    mapForEach(this.entries, (entry, fd) => {
      if (entry.preopen !== undefined) return;
      arrayAppend(candidates, fd);
    });
    const fds: number[] = [];
    for (let index = 0; index < candidates.length; index++) {
      const fd = candidates[index]!;
      const live = this.#validate(fd);
      if (live && live.preopen === undefined) arrayAppend(fds, fd);
    }
    arraySort(fds, (left, right) => left - right);
    return fds;
  }
  /** Live descriptor bindings in ascending fd order, including preopens and close-on-exec entries. */
  snapshotAll(): {
    readonly fd: number;
    readonly descriptor: Descriptor;
    readonly cloexec: boolean;
  }[] {
    const candidates: number[] = [];
    mapForEach(this.entries, (_entry, fd) => {
      arrayAppend(candidates, fd);
    });
    arraySort(candidates, (left, right) => left - right);
    const snapshot: {
      readonly fd: number;
      readonly descriptor: Descriptor;
      readonly cloexec: boolean;
    }[] = [];
    for (let index = 0; index < candidates.length; index++) {
      const fd = candidates[index]!;
      const cloexec = this.closeOnExec(fd);
      if (cloexec === undefined) continue;
      const live = mapGet(this.entries, fd);
      if (!live) continue;
      arrayAppend(snapshot, { fd, descriptor: live, cloexec });
    }
    return snapshot;
  }
  /** Non-consuming runtime_proc classification; independent of rights and preview1 filetype. */
  kind(fd: number): number {
    const entry = this.#validate(fd);
    if (!entry) return -8; // WASI EBADF
    switch (entry.resource.kind) {
      case NodeKinds.PIPE:
        return 1;
      case NodeKinds.TERMINAL:
        return 2;
      case NodeKinds.DEVICE:
        return entry.resource.virtualFile ? 3 : 0;
      case NodeKinds.FILE:
        return 3;
      case NodeKinds.DIRECTORY:
        return 4;
      case NodeKinds.SOCKET:
        return 5;
      default:
        return 0;
    }
  }
  add(description: OpenDescription, rights: DescriptorRights, excluded?: number): number {
    const fd = this.#lowestFree(excluded);
    this.addAt(fd, description, rights);
    this.#advance(fd);
    return fd;
  }
  #lowestFree(excluded?: number): number {
    const reserved =
      excluded !== undefined &&
      excluded >= 0 &&
      excluded <= MAX_DESCRIPTOR &&
      numberIsInteger(excluded) &&
      !mapHas(this.entries, excluded)
        ? 1
        : 0;
    if (mapSize(this.entries) > MAX_DESCRIPTOR - reserved)
      throw new RangeError("descriptor table is full");
    let fd = this.next;
    while (mapHas(this.entries, fd) || fd === excluded) fd = fd === MAX_DESCRIPTOR ? 0 : fd + 1;
    return fd;
  }
  /**
   * Add both ends of a new pipe at the two lowest free descriptors, read end first, or neither. A
   * kernel-attached table installs both slots in one kernel call.
   */
  addPipe(
    read: OpenDescription,
    write: OpenDescription,
    rights: PipeRights,
  ): readonly [number, number] {
    const readRights = {
      rightsBase: rights.readBase,
      rightsInheriting: 0n,
      cloexec: rights.cloexec,
    };
    const writeRights = {
      rightsBase: rights.writeBase,
      rightsInheriting: 0n,
      cloexec: rights.cloexec,
    };
    const pair = this.#bindPipe(this.#binding(read, readRights), this.#binding(write, writeRights));
    if (!pair) return this.#addEach(read, write, readRights, writeRights);
    const readBinding = pair[0];
    const writeBinding = pair[1];
    let readFd: number, writeFd: number;
    try {
      readFd = this.#lowestFree();
      writeFd = this.#lowestFree(readFd);
      this.#retainAndCommit(readFd, readBinding);
    } catch (error) {
      this.#releaseBindingHandle(readBinding, false);
      this.#releaseBindingHandle(writeBinding, false);
      throw error;
    }
    try {
      this.#retainAndCommit(writeFd, writeBinding);
    } catch (error) {
      this.close(readFd);
      throw error;
    }
    this.#advance(readFd);
    this.#advance(writeFd);
    return [readFd, writeFd];
  }
  #addEach(
    read: OpenDescription,
    write: OpenDescription,
    readRights: DescriptorRights,
    writeRights: DescriptorRights,
  ): readonly [number, number] {
    const readFd = this.add(read, readRights);
    try {
      return [readFd, this.add(write, writeRights)];
    } catch (error) {
      this.close(readFd);
      throw error;
    }
  }
  /** Install and bind both pipe slots; `undefined` when the table has no kernel to install in. */
  #bindPipe(read: Binding, write: Binding): readonly [Binding, Binding] | undefined {
    const control = this.#control;
    if (!control || !isPipeEnd(read.resource, false) || !isPipeEnd(write.resource, true)) {
      return undefined;
    }
    const slots = control.installPipe(read.rightsBase, write.rightsBase, read.cloexec);
    if (typeof slots === "number") throw bindFailure(slots);
    const readBound = this.#bindOwned(read, slots[0]);
    if (readBound < 0) {
      control.releaseHandle(slots[1].handle);
      throw bindFailure(readBound);
    }
    const writeBound = this.#bindOwned(write, slots[1]);
    if (writeBound < 0) {
      this.#releaseBindingHandle(read, false);
      throw bindFailure(writeBound);
    }
    return [read, write];
  }
  #retainAndCommit(fd: number, binding: Binding): void {
    try {
      binding.description.retain();
    } catch (error) {
      this.#releaseBindingHandle(binding, false);
      throw error;
    }
    this.#commit(fd, binding);
  }
  /** The cursor is a lower bound: every descriptor below it is open. Every path that frees a slot
   * lowers it, so after inserting `fd` it only walks forward over the prefix this insertion
   * already scanned, from the cursor up to `fd`. That stops at a slot freed during the insertion
   * or an excluded slot, keeps both sequential allocation and low-slot reuse linear, and never
   * walks beyond `fd + 1`. A failed insertion never gets here and leaves the cursor untouched. */
  #advance(fd: number): void {
    let next = this.next;
    if (next > fd) return;
    while (next < fd && mapHas(this.entries, next)) next++;
    if (next === fd) next = fd === MAX_DESCRIPTOR ? 0 : fd + 1;
    this.next = next;
  }
  /** Add a descriptor at an exact number without replacing an existing entry. */
  addAt(fd: number, description: OpenDescription, rights: DescriptorRights): number {
    if (!numberIsInteger(fd) || fd < 0 || fd > MAX_DESCRIPTOR)
      throw new RangeError("invalid descriptor number");
    if (mapHas(this.entries, fd)) throw new ErrorConstructor(`descriptor ${fd} is already open`);
    if (mapSize(this.entries) > MAX_DESCRIPTOR) throw new RangeError("descriptor table is full");
    const binding = this.#binding(description, rights);
    const bound = this.#bindKernelSlot(binding, false, false);
    if (bound < 0) throw bindFailure(bound);
    this.#retainAndCommit(fd, binding);
    return fd;
  }
  /** The one place a binding is constructed, before its description is retained. Every field is
   * own data, and optional inputs are read only as own data, so no inherited accessor runs with
   * a binding or its attributes in hand. */
  #binding(description: OpenDescription, rights: DescriptorRights): Binding {
    const preopen = ownValue(rights, "preopen");
    return {
      description,
      resource: description.resource,
      rightsBase: rights.rightsBase,
      rightsInheriting: rights.rightsInheriting,
      preopen: typeof preopen === "string" ? preopen : undefined,
      cloexec: ownValue(rights, "cloexec") === true,
      tableId: this.#tableId,
      kernelFd: undefined,
      ownsHandle: false,
      handleReleased: false,
      slotGen: undefined,
      slotDescId: undefined,
      slotIncarnation: undefined,
      slotKind: undefined,
      endpointId: undefined,
      slotAccess: undefined,
      slotHandle: undefined,
      slotStream: undefined,
    };
  }
  /** Publishes a binding whose description the caller just retained. Retaining or closing can run
   * outside code; if that filled `fd`, the new reference is dropped instead of overwriting. */
  #commit(fd: number, binding: Binding): void {
    if (!mapHas(this.entries, fd)) {
      this.#publish(fd, binding);
      return;
    }
    this.#releaseBindingHandle(binding, false);
    let dropThrew = false;
    let dropError: unknown;
    try {
      binding.description.drop();
    } catch (error) {
      dropThrew = true;
      dropError = error;
    }
    const collision = new ErrorConstructor(`descriptor ${fd} is already open`);
    if (dropThrew) throw createAggregateError([collision, dropError], "descriptor release failed");
    throw collision;
  }
  #publish(fd: number, binding: Binding): void {
    mapSet(this.entries, fd, binding);
    this.#trackDescription(binding.description);
    const handle = bindingHandle(binding);
    if (binding.kernelFd !== undefined && handle !== undefined) {
      this.#trackHandle(handle);
    }
    if (fd === this.next) this.next = fd === MAX_DESCRIPTOR ? 0 : fd + 1;
  }
  open(
    resource: Resource,
    rightsBase: bigint,
    rightsInheriting: bigint,
    release?: () => void,
    preopen?: string,
  ): number {
    return this.add(describeResource(resource, release), { rightsBase, rightsInheriting, preopen });
  }
  openAt(
    fd: number,
    resource: Resource,
    rightsBase: bigint,
    rightsInheriting: bigint,
    release?: () => void,
    preopen?: string,
  ): number {
    return this.addAt(fd, describeResource(resource, release), {
      rightsBase,
      rightsInheriting,
      preopen,
    });
  }
  /** Plain dup: the lowest free descriptor, found from the allocator cursor. */
  dup(fd: number): number {
    return this.dupFrom(fd, 0, false);
  }
  /**
   * Create a new alias of `source` with attenuated rights in a single atomic kernel turn
   * (`fd_reopen` / `fd_reopen_alias`), checking `source`'s slot incarnation so a concurrent
   * replacement returns `-ESTALE` instead of cloning the replacement slot.
   */
  addAlias(source: Descriptor, rights: DescriptorRights, excluded?: number): number {
    const srcHandle = this.#ownHandleOf(source);
    if (!this.#control || srcHandle === undefined) {
      return this.add(source.description, rights, excluded);
    }
    const reserved =
      excluded !== undefined &&
      excluded >= 0 &&
      excluded <= MAX_DESCRIPTOR &&
      numberIsInteger(excluded) &&
      !mapHas(this.entries, excluded)
        ? 1
        : 0;
    if (mapSize(this.entries) > MAX_DESCRIPTOR - reserved) {
      throw new RangeError("descriptor table is full");
    }
    let target = this.next;
    while (mapHas(this.entries, target) || target === excluded) {
      target = target === MAX_DESCRIPTOR ? 0 : target + 1;
    }
    const binding = this.#binding(source.description, rights);
    const expectedSrcIncarnation = descriptorSlotIncarnation(source);
    const bound = this.#bindKernelSlot(binding, true, false, srcHandle, {
      expectedSrcIncarnation,
      ...(source.resource.kind === NodeKinds.SOCKET
        ? { attenuateWasiRights: rights.rightsBase }
        : {}),
    });
    if (bound < 0) return bound;
    try {
      binding.description.retain();
    } catch (error) {
      this.#releaseBindingHandle(binding, false);
      throw error;
    }
    this.#commit(target, binding);
    this.#advance(target);
    return target;
  }
  /** F_DUPFD: bind the lowest free descriptor at or above `minimum`. Returns -EBADF, or -EMFILE
   * when no descriptor at or above `minimum` is free. */
  dupFrom(fd: number, minimum: number, cloexec: boolean): number {
    const entry = this.#validate(fd);
    if (!entry) return -8;
    const target = this.#findDupTarget(minimum);
    if (target < 0) return target;
    // Preopen discovery belongs to the binding, not the shared description.
    const binding = this.#binding(entry.description, {
      rightsBase: entry.rightsBase,
      rightsInheriting: entry.rightsInheriting,
      cloexec,
    });
    binding.resource = entry.resource;
    const srcHandle = bindingHandle(entry);
    const bound = this.#bindKernelSlot(binding, true, false, srcHandle);
    if (bound < 0) {
      if (bound === -8 || bound === -72) {
        this.#evictStale(fd, entry);
        return -8;
      }
      return bound;
    }
    try {
      binding.description.retain();
    } catch (error) {
      this.#releaseBindingHandle(binding, false);
      throw error;
    }
    this.#commit(target, binding);
    if (minimum <= this.next) this.#advance(target);
    return target;
  }
  #findDupTarget(minimum: number): number {
    if (minimum <= this.next) {
      if (mapSize(this.entries) > MAX_DESCRIPTOR) return -33;
      let candidate = this.next;
      while (mapHas(this.entries, candidate)) {
        candidate = candidate === MAX_DESCRIPTOR ? 0 : candidate + 1;
      }
      return candidate;
    }
    let target = minimum;
    while (mapHas(this.entries, target)) {
      if (target === MAX_DESCRIPTOR) return -33;
      target++;
    }
    return target;
  }
  /** dup2/dup3 onto a different descriptor. The duplicate is bound at `target` before the
   * replaced binding's close hook and release run, and each of those runs even if the other
   * throws. Neither fails the duplication; errors go to the table's teardown owner, as on Linux. */
  dupTo(fd: number, target: number, cloexec: boolean): number {
    const entry = this.#validate(fd);
    if (!entry) return -8;
    const binding = this.#binding(entry.description, {
      rightsBase: entry.rightsBase,
      rightsInheriting: entry.rightsInheriting,
      cloexec,
    });
    binding.resource = entry.resource;
    binding.description.retain();
    // Replace whatever holds `target` once retaining has run, so nothing is overwritten unreleased.
    const replaced = mapGet(this.entries, target);
    let bound: number;
    try {
      bound = this.#bindDupToKernelSlot(entry, binding, replaced, cloexec);
    } catch (error) {
      binding.description.drop();
      throw error;
    }
    if (bound < 0) {
      binding.description.drop();
      if (bound === -8 || bound === -72) {
        this.#evictStale(fd, entry);
        return -8;
      }
      return bound;
    }
    if (replaced) this.#untrackBinding(replaced);
    this.#publish(target, binding);
    if (replaced) this.#releaseReplaced(replaced);
    return target;
  }
  #bindDupToKernelSlot(
    source: Binding,
    binding: Binding,
    replaced: Binding | undefined,
    cloexec: boolean,
  ): number {
    const control = this.#control;
    const srcHandle = bindingHandle(source);
    if (!control || source.kernelFd === undefined || srcHandle === undefined) {
      return 0;
    }
    const dstHandle = replaced ? bindingHandle(replaced) : undefined;
    const canTryDup2 =
      replaced !== undefined &&
      replaced.kernelFd !== undefined &&
      dstHandle !== undefined &&
      dstHandle !== srcHandle;
    if (canTryDup2) {
      const dup2Result = control.dup2Handle(srcHandle, dstHandle, cloexec);
      if (typeof dup2Result === "object") {
        // The destination kernel handle was atomically replaced in VfsWasiFileSystem.
        replaced.handleReleased = true;
        replaced.ownsHandle = false;
        return this.#bindOwned(binding, dup2Result);
      }
      if (typeof dup2Result === "number") return dup2Result;
      // "stale-dst" (replaced slot already changed in kernel) or "held-dst" (held for rollback):
      // fall back to allocating a fresh duplicate kernel slot without disturbing the reused/held fd.
    }
    const duped = control.dupHandle(srcHandle, cloexec);
    if (typeof duped === "number") return duped;
    return this.#bindOwned(binding, duped);
  }
  #releaseReplaced(entry: Binding): void {
    const description = entry.description;
    const hasSibling = this.#hasSiblingInTable(description);
    try {
      if (this.#forkStack.length === 0) this.#onClose?.(entry);
    } catch (error) {
      this.recordCleanupFailure(error);
    }
    try {
      this.#releaseBindingHandle(entry, hasSibling);
    } catch (error) {
      this.recordCleanupFailure(error);
    }
    try {
      description.drop();
    } catch (error) {
      this.recordCleanupFailure(error);
    }
  }
  /** Close-on-exec for `fd`, or undefined when the descriptor is not open. */
  closeOnExec(fd: number): boolean | undefined {
    const entry = this.#validate(fd);
    if (!entry) return undefined;
    const handle = bindingHandle(entry);
    if (
      this.#control &&
      entry.kernelFd !== undefined &&
      entry.slotGen === undefined &&
      handle !== undefined
    ) {
      const live = this.#control.getCloexec(handle);
      if (live === undefined) {
        this.#evictStale(fd, entry);
        return undefined;
      }
      entry.cloexec = live;
    }
    return entry.cloexec;
  }
  /** Set or clear one binding's close-on-exec flag. Returns WASI errno (0 on success). */
  setCloexec(fd: number, cloexec: boolean): number {
    const entry = this.#validate(fd);
    if (!entry) return EBADF;
    const handle = bindingHandle(entry);
    if (this.#control && entry.kernelFd !== undefined && handle !== undefined) {
      const err = this.#control.setCloexec(handle, cloexec);
      if (err === EBADF || err === ESTALE) {
        this.#evictStale(fd, entry);
        return err;
      }
      if (err !== 0) return err;
      entry.cloexec = cloexec;
      if (!this.#adoptFlagStep(entry, handle)) entry.slotGen = GRANT_STALE;
      return 0;
    }
    entry.cloexec = cloexec;
    return 0;
  }
  /**
   * Monotonically attenuate descriptor rights. A kernel-backed binding asks the kernel, the only
   * writer of its grant, and caches the exact result. Returns WASI errno (0 on success).
   */
  setRights(fd: number, base: bigint, inheriting: bigint): number {
    const entry = this.#validate(fd);
    if (!entry) return EBADF;
    if (
      (base & entry.rightsBase) !== base ||
      (inheriting & entry.rightsInheriting) !== inheriting
    ) {
      return 76;
    }
    const handle = bindingHandle(entry);
    if (!this.#control || entry.kernelFd === undefined || handle === undefined) {
      entry.rightsBase = base;
      entry.rightsInheriting = inheriting;
      return 0;
    }
    const grant = this.#control.narrowGrant(handle, base, inheriting, { kernelRights: true });
    if (typeof grant !== "number") {
      this.#applyGrant(entry, grant);
      return 0;
    }
    if (grant === -EBADF || grant === -ESTALE) this.#evictStale(fd, entry);
    return -grant;
  }
  /** Retain before replacing, including when both bindings already share the description. */
  inherit(fd: number, source: Descriptor): void {
    if (!numberIsInteger(fd) || fd < 0 || fd > MAX_DESCRIPTOR)
      throw new RangeError("invalid descriptor number");
    const binding = this.#binding(source.description, {
      rightsBase: source.rightsBase,
      rightsInheriting: source.rightsInheriting,
    });
    binding.resource = source.resource;
    const sourceTableId = ownValue(source, "tableId");
    const isForeignTable = typeof sourceTableId === "number" && sourceTableId !== this.#tableId;
    const srcHandle = this.#ownHandleOf(source) ?? descriptorHandle(source);
    const duplicate =
      isForeignTable &&
      (ownValue(source, "ownsHandle") === true || source.resource.kind === NodeKinds.SOCKET);
    const bound = this.#bindKernelSlot(binding, duplicate, false, srcHandle);
    if (bound < 0) throw bindFailure(bound);
    // A duplicated file or socket handle is this table's own; an endpoint slot stream keeps its
    // description, which carries the stream's close.
    if (duplicate && binding.ownsHandle && binding.slotHandle === undefined) {
      binding.description = new OpenDescription(binding.resource);
    }
    this.#replace(fd, binding);
  }
  /** Restore a complete descriptor binding, including preopen metadata, after a failed transaction. */
  restore(fd: number, source: Descriptor): void {
    if (!numberIsInteger(fd) || fd < 0 || fd > MAX_DESCRIPTOR)
      throw new RangeError("invalid descriptor number");
    // A source this table handed out carries its own flag; any other source restores unflagged.
    const binding = this.#binding(source.description, source);
    binding.resource = source.resource;
    const srcHandle = this.#ownHandleOf(source);
    const retainExisting = srcHandle !== undefined && ownValue(source, "handleReleased") === true;
    const bound = this.#bindKernelSlot(binding, false, retainExisting, srcHandle);
    if (bound < 0) throw bindFailure(bound);
    this.#replace(fd, binding);
  }
  #replace(fd: number, binding: Binding): void {
    try {
      binding.description.retain();
    } catch (error) {
      this.#releaseBindingHandle(binding, false);
      throw error;
    }
    try {
      this.close(fd);
    } catch (error) {
      this.#rollbackRetain(binding, error);
    }
    this.#commit(fd, binding);
  }
  #rollbackRetain(binding: Binding, cause: unknown): never {
    this.#releaseBindingHandle(binding, false);
    try {
      binding.description.drop();
    } catch (dropError) {
      throw createAggregateError([cause, dropError], "descriptor release failed");
    }
    throw cause;
  }
  close(fd: number): boolean {
    const entry = mapGet(this.entries, fd);
    if (!entry) return false;
    mapDelete(this.entries, fd);
    if (fd < this.next) this.next = fd;
    this.#untrackBinding(entry);
    this.#closeEntry(entry);
    return true;
  }
  #closeEntry(entry: Binding): void {
    const description = entry.description;
    const hasSibling = this.#hasSiblingInTable(description);
    const errors: unknown[] = [];
    try {
      if (this.#forkStack.length === 0) this.#onClose?.(entry);
    } catch (error) {
      arrayAppend(errors, error);
    }
    try {
      this.#releaseBindingHandle(entry, hasSibling);
    } catch (error) {
      arrayAppend(errors, error);
    }
    try {
      description.drop();
    } catch (error) {
      arrayAppend(errors, error);
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) throw createAggregateError(errors, "descriptor close failed");
  }
  renumber(from: number, to: number): boolean {
    const entry = this.#validate(from);
    const replaced = this.#validate(to);
    if (!entry || !replaced) return false;
    if (from === to) return true;
    mapSet(this.entries, to, entry);
    mapDelete(this.entries, from);
    if (from < this.next) this.next = from;
    this.#untrackBinding(replaced);
    this.#closeEntry(replaced);
    return true;
  }
  #drainCleanupFailures(errors: unknown[]): void {
    const pending = this.cleanupFailures;
    if (pending.length === 0) return;
    this.cleanupFailures = [];
    for (let index = 0; index < pending.length; index++) arrayAppend(errors, pending[index]);
  }
  dispose(): void {
    const errors = this.cleanupFailures;
    this.cleanupFailures = [];
    this.#batchReleases(() =>
      mapForEach(this.entries, (_entry, fd) => this.#closeCollecting(fd, errors, true)),
    );
    if (errors.length) throw createAggregateError(errors, "descriptor release failed");
  }
  #closeCollecting(fd: number, errors: unknown[], drainCleanup: boolean): void {
    try {
      this.close(fd);
    } catch (error) {
      arrayAppend(errors, error);
    }
    if (drainCleanup) this.#drainCleanupFailures(errors);
  }
  closeUnlisted(fds: readonly number[]): void {
    const keep = new MapConstructor<number, true>();
    for (let index = 0; index < fds.length; index++) mapSet(keep, fds[index]!, true);
    const errors: unknown[] = [];
    this.#batchReleases(() =>
      mapForEach(this.entries, (_entry, fd) => {
        if (!mapHas(keep, fd)) this.#closeCollecting(fd, errors, false);
      }),
    );
    if (errors.length) throw createAggregateError(errors, "unlisted descriptor release failed");
  }
}
