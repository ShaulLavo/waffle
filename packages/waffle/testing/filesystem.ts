/**
 * An in-process filesystem for consumer unit tests in Bun or Node: no browser, no Worker. It runs
 * the real VFS engine and drivers, so its roots behave like `runtime.filesystem` roots, errno codes
 * and ownership included. Nothing in the runtime or the kernel Worker imports this module.
 */
import { FaultingMemoryDisk } from "../vfs/diskfs/disk.js";
import { DiskfsDriver } from "../vfs/diskfs/engine.js";
import { VfsEngine } from "../vfs/engine.js";
import { Errno, VfsErrnoError } from "../vfs/errno.js";
import { PublicRootedHandle, reconcileOperationOnDriver } from "../vfs/public/handles.js";
import type { Filesystem, OperationId, OperationReceipt } from "../vfs/public/types.js";
import { TmpfsBudget, TmpfsDriver } from "../vfs/tmpfs.js";
import { DEFAULT_GUEST_GID, DEFAULT_GUEST_UID, type FilesystemDriver } from "../vfs/types.js";

export interface TestFilesystemOptions {
  /**
   * `"memory"` (the default) mounts tmpfs at `/`, like a runtime with `storage: "memory"`. `"disk"`
   * mounts diskfs over an in-memory disk: the format IndexedDB and OPFS workspaces use, with
   * durable publication receipts and `reconcile`.
   */
  readonly storage?: "memory" | "disk";
  /** Byte budget for `storage: "memory"`, 64 MiB by default. A write past it fails with `ENOSPC`. */
  readonly maxBytes?: number;
}

export interface TestFilesystem extends Filesystem {
  /**
   * Close every root, open file, revision reader, directory or watch iterator and stage this
   * filesystem handed out, then release its storage. Later calls on any of them fail with
   * `EBADF`. Calling it again returns the same teardown.
   */
  dispose(): Promise<void>;
}

const DEFAULT_MAX_BYTES = 64 * 1024 * 1024;
/** Methods that end an object's life; the tracker stops holding it once one is called. */
const RELEASING_METHODS = new Set<PropertyKey>(["close", "release", "abort", "return"]);
/** Methods that return synchronously (iterables); every other method returns a promise. */
const SYNC_METHODS = new Set<PropertyKey>(["readdir", "watch", Symbol.asyncIterator]);

function openDriver(options: TestFilesystemOptions): Promise<FilesystemDriver> | FilesystemDriver {
  const owner = { uid: DEFAULT_GUEST_UID, gid: DEFAULT_GUEST_GID };
  if (options.storage === "disk") {
    return DiskfsDriver.open(new FaultingMemoryDisk(), { formatIfEmpty: true, ...owner });
  }
  const budget = new TmpfsBudget(options.maxBytes ?? DEFAULT_MAX_BYTES);
  return new TmpfsDriver({ budget, rootMode: 0o755, ...owner });
}

type Method = (...args: unknown[]) => unknown;

/** A root, open file, reader, stage, sealed tree or iterator: anything holding kernel state. */
function isResource(value: unknown): value is object {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<PropertyKey, unknown>;
  if (typeof record[Symbol.asyncIterator] === "function") return true;
  return Array.from(RELEASING_METHODS).some((name) => typeof record[name] === "function");
}

/**
 * Hands out every kernel object behind a proxy, the way the kernel Worker hands the page handles:
 * arguments are unwrapped back to the kernel objects, results that hold state are wrapped and
 * tracked, and after `revokeAll` every call fails with `EBADF`.
 */
class ResourceTracker {
  private revoked = false;
  private readonly live = new Set<object>();
  private readonly targets = new WeakMap<object, object>();
  private readonly proxies = new WeakMap<object, object>();

  wrap<T>(value: T): T {
    if (!isResource(value)) return value;
    const existing = this.proxies.get(value);
    if (existing) return existing as T;
    const target = value;
    this.live.add(target);
    const proxy = new Proxy(target, {
      get: (object, key) => {
        const member: unknown = Reflect.get(object, key, object);
        if (typeof member !== "function") return this.wrap(member);
        return (...args: unknown[]) => this.call(object, key, member as Method, args);
      },
    });
    this.targets.set(proxy, target);
    this.proxies.set(target, proxy);
    return proxy;
  }

  /** Stop admitting calls, then release what is still held, newest first. */
  async revokeAll(): Promise<void> {
    this.revoked = true;
    for (const target of Array.from(this.live).reverse()) await release(target);
    this.live.clear();
  }

  private call(object: object, key: PropertyKey, member: Method, args: unknown[]): unknown {
    if (this.revoked) return disposedFailure(key);
    const unwrapped = args.map((arg) => this.unwrap(arg));
    if (RELEASING_METHODS.has(key)) this.live.delete(object);
    const result = Reflect.apply(member, object, unwrapped);
    if (result instanceof Promise) return result.then((settled: unknown) => this.wrap(settled));
    return this.wrap(result);
  }

  private unwrap(arg: unknown): unknown {
    if (typeof arg !== "object" || arg === null) return arg;
    return this.targets.get(arg) ?? arg;
  }
}

function disposedFailure(key: PropertyKey): Promise<never> {
  const error = new VfsErrnoError(Errno.EBADF, "Test filesystem is disposed");
  if (SYNC_METHODS.has(key)) throw error;
  return Promise.reject(error);
}

async function release(target: object): Promise<void> {
  const record = target as Record<string, unknown>;
  const name = ["close", "abort", "release", "return"].find(
    (key) => typeof record[key] === "function",
  );
  if (!name) return;
  await Promise.resolve()
    .then(() => (record[name] as Method).call(target))
    .catch(() => {});
}

/** Create an empty filesystem. Open roots with `root(path, options)`, as on `runtime.filesystem`. */
export async function createTestFilesystem(
  options: TestFilesystemOptions = {},
): Promise<TestFilesystem> {
  const engine = new VfsEngine();
  const driver = await openDriver(options);
  const mount = await engine.mount({ at: "/", driver });
  const ownerId = Symbol("test-filesystem");
  const receipts = new Map<OperationId, OperationReceipt>();
  const tracker = new ResourceTracker();
  let disposing: Promise<void> | undefined;
  const assertOpen = (): void => {
    if (disposing) throw new VfsErrnoError(Errno.EBADF, "Test filesystem is disposed");
  };
  return {
    async root(path, rootOptions) {
      assertOpen();
      const inner = await engine.openRoot(path, rootOptions ?? {});
      return tracker.wrap(new PublicRootedHandle(ownerId, engine, inner, driver, receipts));
    },
    async sync() {
      assertOpen();
      return engine.syncAll();
    },
    async reconcile(volume, operation) {
      assertOpen();
      if (volume !== driver.volumeId) return { status: "unknown", reason: "unavailable" };
      const stored = receipts.get(operation);
      if (stored) return { status: "committed", receipt: stored };
      return reconcileOperationOnDriver(volume, driver, operation);
    },
    dispose() {
      disposing ??= tracker.revokeAll().then(() => engine.unmount(mount.id));
      return disposing;
    },
  };
}
