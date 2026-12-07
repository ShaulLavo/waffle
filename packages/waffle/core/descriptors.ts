import {
  arrayAppend,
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
import type { DescriptorControl, FileHandle, SlotCacheSnapshot } from "./filesystem.js";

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
  /** Shared sequence incremented and notified after readiness changes. */
  readonly notification?: Int32Array;
  recv?(chunks: readonly Uint8Array[], waitall: boolean): number;
  shutdown?(how: number): number;
  /** Listener-only operation. Returns a new owned socket or negative WASI errno. */
  accept?(flags: number): Stream | number;
  close?(): void;
  /** A process gets independent capabilities; dup within one process keeps its description. */
  forProcess?(pid: number): Stream;
  /** Freeze shared I/O before releasing references or requesting physical termination. */
  revoke?(): void;
}
export type Resource =
  | { kind: "file"; handle: FileHandle; append: boolean; fdflags?: number }
  | { kind: "directory"; handle: FileHandle }
  | Stream;

export function describeResource(resource: Resource, release?: () => void): OpenDescription {
  return new OpenDescription(
    resource,
    release ??
      (resource.kind !== "file" && resource.kind !== "directory"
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
 * binding as its receiver. */
interface Binding extends Descriptor {
  cloexec: boolean;
  tableId: number;
  kernelFd: number | undefined;
  ownsKernelFd: boolean;
  slotGen: number | undefined;
  slotDescId: number | undefined;
  slotAccess: number | undefined;
}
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
let nextTableId = 1;
/** Successful runtime_proc fd results must also be nonnegative WASM i32 values. */
export const MAX_DESCRIPTOR = 0x7fffffff;
export class DescriptorTable {
  private entries = new MapConstructor<number, Binding>();
  private next = 0;
  private cleanupFailures: unknown[] = [];
  readonly #tableId = nextTableId++;
  #control?: DescriptorControl;
  #onClose?: (entry: Descriptor) => void;
  /** Attach the kernel descriptor-control bridge for slot-cache validation and fd control. */
  attachKernelControl(control: DescriptorControl | undefined): void {
    this.#control = control;
    if (!control) return;
    const seenDescriptions = new MapConstructor<OpenDescription, true>();
    mapForEach(this.entries, (entry) => {
      if (entry.kernelFd !== undefined) {
        mapSet(seenDescriptions, entry.description, true);
        return;
      }
      const duplicate = mapHas(seenDescriptions, entry.description);
      mapSet(seenDescriptions, entry.description, true);
      this.#attachExistingKernelSlot(entry, duplicate);
    });
  }
  #attachExistingKernelSlot(entry: Binding, duplicate: boolean): void {
    const resource = entry.resource;
    if (resource.kind !== "file" && resource.kind !== "directory") return;
    const baseFd = this.#control?.kernelFdFor(resource.handle);
    if (baseFd === undefined) return;
    const bound = this.#bindKernelSlot(entry, duplicate, baseFd);
    if (bound < 0) throw new ErrorConstructor(`kernel descriptor bind failed (${bound})`);
  }
  /** Host-internal hook invoked before dropping a closed descriptor's open description. */
  setOnClose(callback: ((entry: Descriptor) => void) | undefined): void {
    this.#onClose = callback;
  }
  /** Deliver a failed transferred-resource release to this table's teardown owner once. */
  recordCleanupFailure(error: unknown): void {
    arrayAppend(this.cleanupFailures, error);
  }
  get(fd: number): Descriptor | undefined {
    return this.#validate(fd);
  }
  /** Publish a direct-plane hazard-pointer pin for `fd`'s underlying kernel slot, if backed. */
  pinSlot(fd: number, requiredAccess = 0): SlotCacheSnapshot | undefined {
    const entry = this.#validate(fd);
    if (!entry || entry.kernelFd === undefined) return undefined;
    return this.#control?.pinSlot?.(entry.kernelFd, requiredAccess);
  }
  /** Clear this lane's active direct-plane hazard-pointer pin. */
  unpinSlot(): void {
    this.#control?.unpinSlot?.();
  }
  #readLiveSlot(kernelFd: number): SlotCacheSnapshot | undefined {
    if (!this.#control) return undefined;
    const status = this.#control.readSlot(kernelFd);
    return status === "closed" ? undefined : status;
  }
  #syncSnapshot(binding: Binding, snapshot: SlotCacheSnapshot | undefined): void {
    if (!snapshot) {
      binding.slotGen = undefined;
      binding.slotDescId = undefined;
      binding.slotAccess = undefined;
      return;
    }
    binding.slotGen = snapshot.generation;
    binding.slotDescId = snapshot.descId;
    binding.slotAccess = snapshot.access;
  }
  #applySlotSnapshot(entry: Binding, status: SlotCacheSnapshot): void {
    if (entry.slotGen === undefined) {
      this.#syncSnapshot(entry, status);
      return;
    }
    if (status.generation === entry.slotGen) return;
    entry.slotGen = status.generation;
    entry.cloexec = status.cloexec;
    if (entry.slotAccess !== undefined && (status.access & entry.slotAccess) !== entry.slotAccess) {
      entry.rightsBase &= status.rightsMask;
      entry.slotAccess = status.access;
    }
  }
  #validate(fd: number): Binding | undefined {
    const entry = mapGet(this.entries, fd);
    if (!entry) return undefined;
    if (!this.#control || entry.kernelFd === undefined) return entry;
    const status = this.#control.readSlot(entry.kernelFd);
    if (status === undefined) return entry;
    if (
      status === "closed" ||
      (entry.slotDescId !== undefined && status.descId !== entry.slotDescId)
    ) {
      this.#evictStale(fd, entry);
      return undefined;
    }
    this.#applySlotSnapshot(entry, status);
    return entry;
  }
  #evictStale(fd: number, entry: Binding): void {
    mapDelete(this.entries, fd);
    if (fd < this.next) this.next = fd;
    entry.ownsKernelFd = false;
    entry.kernelFd = undefined;
    entry.slotGen = undefined;
    entry.slotDescId = undefined;
    entry.slotAccess = undefined;
    this.#closeEntry(entry);
  }
  #srcKernelFd(source: Descriptor): number | undefined {
    return ownValue(source, "tableId") === this.#tableId ? descriptorKernelFd(source) : undefined;
  }
  #bindKernelSlot(binding: Binding, duplicate: boolean, srcKernelFd?: number): number {
    const control = this.#control;
    if (!control) return 0;
    const resource = binding.resource;
    if (resource.kind !== "file" && resource.kind !== "directory") return 0;
    const baseFd = srcKernelFd ?? control.kernelFdFor(resource.handle);
    if (baseFd === undefined) return 0;
    if (duplicate || binding.description.references > 0) {
      const duped = control.dupFd(baseFd, binding.cloexec);
      if (duped < 0) return duped;
      binding.kernelFd = duped;
      binding.ownsKernelFd = true;
      this.#syncSnapshot(binding, this.#readLiveSlot(duped));
      return 0;
    }
    binding.kernelFd = baseFd;
    binding.ownsKernelFd = false;
    if (binding.cloexec) control.setCloexec(baseFd, true);
    this.#syncSnapshot(binding, this.#readLiveSlot(baseFd));
    return 0;
  }
  #releaseOwnedKernelFd(binding: Binding): void {
    if (!binding.ownsKernelFd || binding.kernelFd === undefined) return;
    const kernelFd = binding.kernelFd;
    const descId = binding.slotDescId;
    binding.ownsKernelFd = false;
    this.#control?.closeFd(kernelFd, descId);
  }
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
  /** The caller's live root capability, including any guest rights reductions. */
  rootPreopen(): Descriptor | undefined {
    let root: Descriptor | undefined;
    mapForEach(this.entries, (entry) => {
      if (entry.preopen === "/" && entry.resource.kind === "directory") root = entry;
    });
    return root;
  }
  /** Open descriptor numbers in ascending order, excluding preopened directories. */
  inheritable(): number[] {
    const fds: number[] = [];
    mapForEach(this.entries, (entry, fd) => {
      if (entry.preopen !== undefined) return;
      arrayAppend(fds, fd);
    });
    fds.sort((left, right) => left - right);
    return fds;
  }
  /** Non-consuming runtime_proc classification; independent of rights and preview1 filetype. */
  kind(fd: number): number {
    const entry = this.#validate(fd);
    if (!entry) return -8; // WASI EBADF
    switch (entry.resource.kind) {
      case "pipe":
        return 1;
      case "terminal":
        return 2;
      case "device":
        return entry.resource.virtualFile ? 3 : 0;
      case "file":
        return 3;
      case "directory":
        return 4;
      case "socket":
        return 5;
      default:
        return 0;
    }
  }
  add(description: OpenDescription, rights: DescriptorRights, excluded?: number): number {
    const reserved =
      excluded !== undefined &&
      excluded >= 0 &&
      excluded <= MAX_DESCRIPTOR &&
      Number.isInteger(excluded) &&
      !mapHas(this.entries, excluded)
        ? 1
        : 0;
    if (mapSize(this.entries) > MAX_DESCRIPTOR - reserved)
      throw new RangeError("descriptor table is full");
    let fd = this.next;
    while (mapHas(this.entries, fd) || fd === excluded) fd = fd === MAX_DESCRIPTOR ? 0 : fd + 1;
    this.addAt(fd, description, rights);
    this.#advance(fd);
    return fd;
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
    const bound = this.#bindKernelSlot(binding, false);
    if (bound < 0) throw new ErrorConstructor(`kernel descriptor bind failed (${bound})`);
    try {
      description.retain();
    } catch (error) {
      this.#releaseOwnedKernelFd(binding);
      throw error;
    }
    this.#commit(fd, binding);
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
      ownsKernelFd: false,
      slotGen: undefined,
      slotDescId: undefined,
      slotAccess: undefined,
    };
  }
  /** Publishes a binding whose description the caller just retained. Retaining or closing can run
   * outside code; if that filled `fd`, the new reference is dropped instead of overwriting. */
  #commit(fd: number, binding: Binding): void {
    if (!mapHas(this.entries, fd)) {
      this.#publish(fd, binding);
      return;
    }
    this.#releaseOwnedKernelFd(binding);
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
    const bound = this.#bindKernelSlot(binding, true, entry.kernelFd);
    if (bound < 0) {
      if (bound === -8) this.#evictStale(fd, entry);
      return bound;
    }
    try {
      binding.description.retain();
    } catch (error) {
      this.#releaseOwnedKernelFd(binding);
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
    binding.description.retain();
    // Replace whatever holds `target` once retaining has run, so nothing is overwritten unreleased.
    const replaced = mapGet(this.entries, target);
    const bound = this.#bindDupToKernelSlot(entry, binding, replaced, cloexec);
    if (bound < 0) {
      binding.description.drop();
      if (bound === -8) this.#evictStale(fd, entry);
      return bound;
    }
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
    if (!control || source.kernelFd === undefined) return 0;
    const canDup2 =
      replaced !== undefined &&
      replaced.ownsKernelFd &&
      replaced.kernelFd !== undefined &&
      replaced.kernelFd !== source.kernelFd;
    const nextFd = canDup2
      ? control.dup2Fd(source.kernelFd, replaced.kernelFd!, cloexec)
      : control.dupFd(source.kernelFd, cloexec);
    if (nextFd < 0) return nextFd;
    if (canDup2) replaced.ownsKernelFd = false;
    binding.kernelFd = nextFd;
    binding.ownsKernelFd = true;
    this.#syncSnapshot(binding, this.#readLiveSlot(nextFd));
    return 0;
  }
  #releaseReplaced(entry: Binding): void {
    const description = entry.description;
    try {
      this.#onClose?.(entry);
    } catch (error) {
      this.recordCleanupFailure(error);
    }
    try {
      this.#releaseOwnedKernelFd(entry);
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
    if (this.#control && entry.kernelFd !== undefined && entry.slotGen === undefined) {
      const live = this.#control.getCloexec(entry.kernelFd);
      if (live === undefined) {
        this.#evictStale(fd, entry);
        return undefined;
      }
      entry.cloexec = live;
    }
    return entry.cloexec;
  }
  /** Set or clear one binding's close-on-exec flag. False means the descriptor is not open. */
  setCloexec(fd: number, cloexec: boolean): boolean {
    const entry = this.#validate(fd);
    if (!entry) return false;
    if (this.#control && entry.kernelFd !== undefined) {
      return this.#setKernelCloexec(fd, entry, cloexec);
    }
    entry.cloexec = cloexec;
    return true;
  }
  #setKernelCloexec(fd: number, entry: Binding, cloexec: boolean): boolean {
    const control = this.#control!;
    if (!entry.ownsKernelFd && entry.description.references > 1) {
      const duped = control.dupFd(entry.kernelFd!, cloexec);
      if (duped < 0) {
        if (duped === -8) this.#evictStale(fd, entry);
        return false;
      }
      entry.kernelFd = duped;
      entry.ownsKernelFd = true;
      entry.cloexec = cloexec;
      this.#syncSnapshot(entry, this.#readLiveSlot(duped));
      return true;
    }
    if (!control.setCloexec(entry.kernelFd!, cloexec)) {
      this.#evictStale(fd, entry);
      return false;
    }
    entry.cloexec = cloexec;
    this.#syncSnapshot(entry, this.#readLiveSlot(entry.kernelFd!));
    return true;
  }
  /** Monotonically attenuate descriptor rights in both the cache and the kernel. */
  setRights(fd: number, base: bigint, inheriting: bigint): "ok" | "badf" | "notcapable" {
    const entry = this.#validate(fd);
    if (!entry) return "badf";
    if (
      (base & entry.rightsBase) !== base ||
      (inheriting & entry.rightsInheriting) !== inheriting
    ) {
      return "notcapable";
    }
    if (this.#control && entry.kernelFd !== undefined) {
      if (!this.#attenuateKernelRights(fd, entry, base)) return "badf";
    }
    entry.rightsBase = base;
    entry.rightsInheriting = inheriting;
    return "ok";
  }
  #attenuateKernelRights(fd: number, entry: Binding, base: bigint): boolean {
    const control = this.#control!;
    let targetFd = entry.kernelFd!;
    let forkedFd: number | undefined;
    if (!entry.ownsKernelFd && entry.description.references > 1) {
      const duped = control.dupFd(targetFd, entry.cloexec);
      if (duped < 0) {
        if (duped === -8) this.#evictStale(fd, entry);
        return false;
      }
      forkedFd = duped;
      targetFd = duped;
    }
    let attenuated = false;
    try {
      attenuated = control.attenuateRights(targetFd, base);
    } catch (error) {
      if (forkedFd !== undefined) control.closeFd(forkedFd);
      throw error;
    }
    if (!attenuated) {
      if (forkedFd !== undefined) control.closeFd(forkedFd);
      this.#evictStale(fd, entry);
      return false;
    }
    if (forkedFd !== undefined) {
      entry.kernelFd = forkedFd;
      entry.ownsKernelFd = true;
    }
    this.#syncSnapshot(entry, this.#readLiveSlot(targetFd));
    return true;
  }
  /** Retain before replacing, including when both bindings already share the description. */
  inherit(fd: number, source: Descriptor): void {
    if (!numberIsInteger(fd) || fd < 0 || fd > MAX_DESCRIPTOR)
      throw new RangeError("invalid descriptor number");
    const binding = this.#binding(source.description, {
      rightsBase: source.rightsBase,
      rightsInheriting: source.rightsInheriting,
    });
    const bound = this.#bindKernelSlot(binding, false, this.#srcKernelFd(source));
    if (bound < 0) throw new ErrorConstructor(`kernel descriptor bind failed (${bound})`);
    this.#replace(fd, binding);
  }
  /** Restore a complete descriptor binding, including preopen metadata, after a failed transaction. */
  restore(fd: number, source: Descriptor): void {
    if (!numberIsInteger(fd) || fd < 0 || fd > MAX_DESCRIPTOR)
      throw new RangeError("invalid descriptor number");
    // A source this table handed out carries its own flag; any other source restores unflagged.
    const binding = this.#binding(source.description, source);
    const bound = this.#bindKernelSlot(binding, false, this.#srcKernelFd(source));
    if (bound < 0) throw new ErrorConstructor(`kernel descriptor bind failed (${bound})`);
    this.#replace(fd, binding);
  }
  #replace(fd: number, binding: Binding): void {
    try {
      binding.description.retain();
    } catch (error) {
      this.#releaseOwnedKernelFd(binding);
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
    this.#releaseOwnedKernelFd(binding);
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
    this.#closeEntry(entry);
    return true;
  }
  #closeEntry(entry: Binding): void {
    const description = entry.description;
    const errors: unknown[] = [];
    try {
      this.#onClose?.(entry);
    } catch (error) {
      arrayAppend(errors, error);
    }
    try {
      this.#releaseOwnedKernelFd(entry);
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
    mapForEach(this.entries, (_entry, fd) => {
      try {
        this.close(fd);
      } catch (error) {
        arrayAppend(errors, error);
      }
      this.#drainCleanupFailures(errors);
    });
    if (errors.length) throw createAggregateError(errors, "descriptor release failed");
  }
  closeUnlisted(fds: readonly number[]): void {
    const keep = new MapConstructor<number, true>();
    for (let index = 0; index < fds.length; index++) mapSet(keep, fds[index]!, true);
    const errors: unknown[] = [];
    mapForEach(this.entries, (_entry, fd) => {
      if (mapHas(keep, fd)) return;
      try {
        this.close(fd);
      } catch (error) {
        arrayAppend(errors, error);
      }
    });
    if (errors.length) throw createAggregateError(errors, "unlisted descriptor release failed");
  }
}
