import {
  arrayAppend,
  descriptor,
  objectHasOwn,
  MapConstructor,
  mapGet,
  mapSet,
  mapHas,
  mapDelete,
  mapSize,
  mapForEach,
} from "../proc/intrinsics/core.ts";
import type { FileHandle } from "./filesystem.js";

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
  | { kind: "file"; handle: FileHandle; offset: number; append: boolean; fdflags?: number }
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
    if (this.released) throw new Error("open description is closed");
    this.count++;
  }
  drop(): void {
    if (this.count === 0) throw new Error("open description has no references");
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
/** A table entry. The close-on-exec flag is an own boolean on every binding, and only the table
 * reads or writes it, so no inherited accessor ever receives a binding as its receiver. */
interface Binding extends Descriptor {
  cloexec: boolean;
}
/** An own data property's value; never runs an inherited or own accessor. An accessor
 * descriptor has no own `value`, so it reads as absent rather than from the prototype chain. */
function ownValue(object: object, key: string): unknown {
  const property = descriptor(object, key);
  if (property === undefined || !objectHasOwn(property, "value")) return undefined;
  return property.value;
}
/** A binding's attributes, read once from caller input before the table changes. */
interface BindingAttributes {
  readonly rightsBase: bigint;
  readonly rightsInheriting: bigint;
  readonly preopen: string | undefined;
  readonly cloexec: boolean;
}
/** Reads every attribute as own data, so no caller code runs while a binding is inserted. */
function bindingAttributes(rights: DescriptorRights): BindingAttributes {
  const rightsBase = ownValue(rights, "rightsBase");
  const rightsInheriting = ownValue(rights, "rightsInheriting");
  if (typeof rightsBase !== "bigint" || typeof rightsInheriting !== "bigint")
    throw new TypeError("descriptor rights must be own bigint data");
  const preopen = ownValue(rights, "preopen");
  return {
    rightsBase,
    rightsInheriting,
    preopen: typeof preopen === "string" ? preopen : undefined,
    cloexec: ownValue(rights, "cloexec") === true,
  };
}
/** Successful runtime_proc fd results must also be nonnegative WASM i32 values. */
export const MAX_DESCRIPTOR = 0x7fffffff;
export class DescriptorTable {
  private entries = new MapConstructor<number, Binding>();
  private next = 0;
  private cleanupFailures: unknown[] = [];
  #onClose?: (entry: Descriptor) => void;
  /** Host-internal hook invoked before dropping a closed descriptor's open description. */
  setOnClose(callback: ((entry: Descriptor) => void) | undefined): void {
    this.#onClose = callback;
  }
  /** Deliver a failed transferred-resource release to this table's teardown owner once. */
  recordCleanupFailure(error: unknown): void {
    arrayAppend(this.cleanupFailures, error);
  }
  get(fd: number): Descriptor | undefined {
    return mapGet(this.entries, fd);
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
    const entry = mapGet(this.entries, fd);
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
    const attributes = bindingAttributes(rights);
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
    const start = this.next;
    let fd = start;
    let skipped: number | undefined;
    while (mapHas(this.entries, fd) || fd === excluded) {
      if (!mapHas(this.entries, fd)) skipped = fd;
      fd = fd === MAX_DESCRIPTOR ? 0 : fd + 1;
    }
    this.#insert(fd, description, attributes);
    // The cursor moves only once the binding exists, so a failed insertion leaves it in place.
    // A close during insertion has already lowered it to the freed slot; keep that rewind.
    if (this.next < start) return fd;
    // An excluded slot stays free for later calls, so the cursor stays on the lowest free one.
    const following = fd === MAX_DESCRIPTOR ? 0 : fd + 1;
    this.next = skipped !== undefined && skipped < fd ? skipped : following;
    return fd;
  }
  /** Add a descriptor at an exact number without replacing an existing entry. */
  addAt(fd: number, description: OpenDescription, rights: DescriptorRights): number {
    return this.#insert(fd, description, bindingAttributes(rights));
  }
  #insert(fd: number, description: OpenDescription, attributes: BindingAttributes): number {
    if (!Number.isInteger(fd) || fd < 0 || fd > MAX_DESCRIPTOR)
      throw new RangeError("invalid descriptor number");
    if (mapHas(this.entries, fd)) throw new Error(`descriptor ${fd} is already open`);
    if (mapSize(this.entries) > MAX_DESCRIPTOR) throw new RangeError("descriptor table is full");
    description.retain();
    this.#bind(fd, description, attributes);
    return fd;
  }
  /** The one place a binding is constructed. The caller has already retained `description`, and
   * `attributes` were read as own data, so every binding field is own data from construction. */
  #bind(fd: number, description: OpenDescription, attributes: BindingAttributes): void {
    const binding: Binding = {
      description,
      resource: description.resource,
      rightsBase: attributes.rightsBase,
      rightsInheriting: attributes.rightsInheriting,
      preopen: attributes.preopen,
      cloexec: attributes.cloexec,
    };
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
    const entry = mapGet(this.entries, fd);
    if (!entry) return -8;
    // Preopen discovery belongs to the binding, not the shared description.
    const rights = {
      rightsBase: entry.rightsBase,
      rightsInheriting: entry.rightsInheriting,
      cloexec,
    };
    // Every descriptor below the cursor is open, so the cursor is the lowest free one.
    if (minimum <= this.next) return this.add(entry.description, rights);
    let target = minimum;
    while (mapHas(this.entries, target)) {
      if (target === MAX_DESCRIPTOR) return -33;
      target++;
    }
    return this.addAt(target, entry.description, rights);
  }
  /** dup2/dup3 onto a different descriptor. The duplicate is bound at `target` before the
   * replaced binding's close hook and release run, and each of those runs even if the other
   * throws. Neither fails the duplication; errors go to the table's teardown owner, as on Linux. */
  dupTo(fd: number, target: number, cloexec: boolean): number {
    const entry = mapGet(this.entries, fd);
    if (!entry) return -8;
    const replaced = mapGet(this.entries, target);
    entry.description.retain();
    this.#bind(target, entry.description, {
      rightsBase: entry.rightsBase,
      rightsInheriting: entry.rightsInheriting,
      preopen: undefined,
      cloexec,
    });
    if (replaced) this.#releaseReplaced(replaced);
    return target;
  }
  #releaseReplaced(entry: Binding): void {
    try {
      this.#onClose?.(entry);
    } catch (error) {
      this.recordCleanupFailure(error);
    }
    try {
      entry.description.drop();
    } catch (error) {
      this.recordCleanupFailure(error);
    }
  }
  /** Close-on-exec for `fd`, or undefined when the descriptor is not open. */
  closeOnExec(fd: number): boolean | undefined {
    return mapGet(this.entries, fd)?.cloexec;
  }
  /** Set or clear one binding's close-on-exec flag. False means the descriptor is not open. */
  setCloexec(fd: number, cloexec: boolean): boolean {
    const entry = mapGet(this.entries, fd);
    if (!entry) return false;
    entry.cloexec = cloexec;
    return true;
  }
  /** Retain before replacing, including when both bindings already share the description. */
  inherit(fd: number, source: Descriptor): void {
    if (!Number.isInteger(fd) || fd < 0 || fd > MAX_DESCRIPTOR)
      throw new RangeError("invalid descriptor number");
    const { rightsBase, rightsInheriting } = bindingAttributes(source);
    source.description.retain();
    this.close(fd);
    this.#bind(fd, source.description, {
      rightsBase,
      rightsInheriting,
      preopen: undefined,
      cloexec: false,
    });
  }
  /** Restore a complete descriptor binding, including preopen metadata, after a failed transaction. */
  restore(fd: number, source: Descriptor): void {
    if (!Number.isInteger(fd) || fd < 0 || fd > MAX_DESCRIPTOR)
      throw new RangeError("invalid descriptor number");
    // A source this table handed out carries its own flag; any other source restores unflagged.
    const attributes = bindingAttributes(source);
    source.description.retain();
    this.close(fd);
    this.#bind(fd, source.description, attributes);
  }
  close(fd: number): boolean {
    const entry = mapGet(this.entries, fd);
    if (!entry) return false;
    mapDelete(this.entries, fd);
    this.next = Math.min(this.next, fd);
    this.#onClose?.(entry);
    entry.description.drop();
    return true;
  }
  renumber(from: number, to: number): boolean {
    const entry = mapGet(this.entries, from);
    if (!entry || !mapHas(this.entries, to)) return false;
    if (from === to) return true;
    this.close(to);
    mapSet(this.entries, to, entry);
    mapDelete(this.entries, from);
    this.next = Math.min(this.next, from);
    return true;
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
    });
    if (errors.length) throw new AggregateError(errors, "descriptor release failed");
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
    if (errors.length) throw new AggregateError(errors, "unlisted descriptor release failed");
  }
}
