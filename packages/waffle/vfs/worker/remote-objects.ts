import { Errno, VfsErrnoError } from "../errno.js";
import {
  KernelRequestType,
  RemoteMethod,
  RemoteValueKind,
  type KernelWorkerRequest,
  type RemoteHandleArg,
  type RemoteObjectRef,
  type RemoteReadArg,
  type RemoteValue,
} from "./protocol.js";

/** Public Spec §12 members the page may invoke on a kernel object; nothing TS-private. */
const REMOTE_METHODS = new Set([
  "stat",
  "open",
  "openRevision",
  "readFile",
  "mkdir",
  "link",
  "linkFrom",
  "symlink",
  "readlink",
  "chmod",
  "setTimes",
  "stageFile",
  "stageTree",
  "replaceFile",
  "replaceContent",
  "replaceSymlink",
  "publishTree",
  "unpublishTree",
  "rename",
  "unlink",
  "rmdir",
  "readdir",
  "watch",
  "reconcile",
  "sync",
  "close",
  "read",
  "write",
  "seek",
  "truncate",
  "lock",
  "duplicate",
  "finish",
  "seal",
  "abort",
  "release",
  "next",
  "return",
]);
const REMOTE_PROPS = ["volume", "version", "size", "identity", "root"] as const;
const RELEASING_METHODS = new Set(["close", "release", "abort", "return"]);

function isRemotable(value: unknown): value is object {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  if (typeof record[Symbol.asyncIterator as unknown as string] === "function") return true;
  return ["close", "release", "abort"].some((name) => typeof record[name] === "function");
}

/**
 * Kernel objects (roots, stages, trees, open files, iterators) held for the page by handle.
 * Arguments name page proxies by handle; results that carry methods come back as handles.
 */
export class RemoteObjectTable {
  private readonly objects = new Map<number, object>();
  /** Watch iterators: a `next` on one parks until a change, so it is never a drained request. */
  private readonly watches = new Set<number>();
  /** Watches ended under the page: its next `next` or `return` hears `done`, not a lost handle. */
  private readonly endedWatches = new Set<number>();
  /** Disposal ended every watch: one opened later ends at once. */
  private watchesEnded = false;
  private nextHandle = 1;

  encode(value: unknown): RemoteValue {
    if (!isRemotable(value)) return { kind: RemoteValueKind.VALUE, value };
    const iterable = (value as Partial<AsyncIterable<unknown>>)[Symbol.asyncIterator];
    const target = iterable ? iterable.call(value) : value;
    const handle = this.nextHandle++;
    this.objects.set(handle, target);
    const props: Record<string, RemoteValue> = {};
    const record = value as Record<string, unknown>;
    for (const name of REMOTE_PROPS) {
      if (!(name in record) || typeof record[name] === "function") continue;
      props[name] = this.encode(record[name]);
    }
    const ref: RemoteObjectRef = { handle, props, iterator: iterable !== undefined };
    return { kind: RemoteValueKind.REMOTE, ref };
  }

  get(handle: number): object {
    const value = this.objects.get(handle);
    if (!value) throw new VfsErrnoError(Errno.EBADF, "Unknown or released kernel object");
    return value;
  }

  release(handle: number): void {
    this.objects.delete(handle);
    this.watches.delete(handle);
    this.endedWatches.delete(handle);
  }

  /** Drop the capabilities created for a reply the page never received. */
  async discardUndelivered(value: RemoteValue): Promise<void> {
    if (value.kind !== "remote") return;
    const object = this.objects.get(value.ref.handle);
    this.release(value.ref.handle);
    if (object) await closeRemote(object);
    for (const child of Object.values(value.ref.props)) await this.discardUndelivered(child);
  }

  /** True for a `next` parked on a watch iterator. */
  parks(req: KernelWorkerRequest): boolean {
    return (
      req.type === KernelRequestType.OBJECT_CALL &&
      req.method === "next" &&
      this.watches.has(req.handle)
    );
  }

  /** End every watch iterator for good: one opened later ends at once too. */
  async endWatches(): Promise<void> {
    this.watchesEnded = true;
    await this.closeWatches();
  }

  /** End every watch iterator, settling each parked `next`, and any later one, with `done`. */
  async closeWatches(): Promise<void> {
    const handles = Array.from(this.watches);
    this.watches.clear();
    for (const handle of handles) {
      const value = this.objects.get(handle);
      this.objects.delete(handle);
      this.endedWatches.add(handle);
      if (value) await closeRemote(value).catch(() => {});
    }
  }

  async call(handle: number, method: string, args: readonly unknown[]): Promise<RemoteValue> {
    if (!REMOTE_METHODS.has(method)) {
      throw new VfsErrnoError(Errno.ENOTSUP, `Kernel object has no public method ${method}`);
    }
    // An ended watch finishes as an exhausted iterator does, consuming its handle.
    if (this.endedWatches.delete(handle) && (method === "next" || method === "return")) {
      return { kind: RemoteValueKind.VALUE, value: { done: true, value: undefined } };
    }
    const target = this.get(handle) as Record<string, unknown>;
    const fn = target[method];
    if (typeof fn !== "function") {
      throw new VfsErrnoError(Errno.ENOTSUP, `Kernel object has no method ${method}`);
    }
    const readInto = readBuffer(args[0]);
    const resolved = Array.from(args, (arg, index) =>
      index === 0 && readInto ? readInto : this.resolveArg(arg),
    );
    let result: unknown;
    try {
      result = await (fn as (...a: unknown[]) => unknown).apply(target, resolved);
    } catch (error) {
      // Like close(2), a terminal call consumes the object even when it reports a failure.
      if (RELEASING_METHODS.has(method)) this.release(handle);
      throw error;
    }
    if (RELEASING_METHODS.has(method) || isFinishedStep(method, result)) this.release(handle);
    if (readInto)
      return { kind: RemoteValueKind.READ, bytes: readInto.subarray(0, Number(result)) };
    const encoded = this.encode(result);
    if (method === RemoteMethod.WATCH && encoded.kind === RemoteValueKind.REMOTE) {
      if (this.watchesEnded) return this.endedWatch(encoded.ref.handle, result as object);
      this.watches.add(encoded.ref.handle);
    }
    return encoded;
  }

  /** A watch opened once watches ended is closed and answered as no watch: the page's iterator ends. */
  private async endedWatch(handle: number, watch: object): Promise<RemoteValue> {
    this.release(handle);
    await closeRemote(watch).catch(() => {});
    return { kind: RemoteValueKind.VALUE, value: undefined };
  }

  private resolveArg(arg: unknown): unknown {
    if (typeof arg !== "object" || arg === null || !("remoteHandle" in arg)) return arg;
    return this.get(Number((arg as RemoteHandleArg).remoteHandle));
  }

  /** Close what the page left open, so mounts and stages release before disks close. */
  async closeAll(): Promise<void> {
    const remaining = Array.from(this.objects.values());
    this.objects.clear();
    this.watches.clear();
    this.endedWatches.clear();
    for (const value of remaining) await closeRemote(value).catch(() => {});
  }
}

function readBuffer(arg: unknown): Uint8Array | undefined {
  if (typeof arg !== "object" || arg === null || !("remoteReadLength" in arg)) return undefined;
  const length = Number((arg as RemoteReadArg).remoteReadLength);
  if (!Number.isSafeInteger(length) || length < 0) {
    throw new VfsErrnoError(Errno.EINVAL, "Invalid read length");
  }
  return new Uint8Array(length);
}

function isFinishedStep(method: string, result: unknown): boolean {
  return method === "next" && (result as IteratorResult<unknown> | undefined)?.done === true;
}

async function closeRemote(value: object): Promise<void> {
  const record = value as Record<string, unknown>;
  for (const name of ["close", "abort", "return", "release"]) {
    const fn = record[name];
    if (typeof fn !== "function") continue;
    await (fn as () => unknown).call(value);
    return;
  }
}
