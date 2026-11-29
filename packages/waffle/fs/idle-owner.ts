import { IndexedDBStorage } from "./indexeddb.js";
import { FilesystemError } from "./protocol.js";
import { VfsError } from "./vfs.js";
import { nodeSize, type MemFS, type Node } from "./memory.js";
import { fileTimeMs } from "../core/filesystem.js";
import type { PersistentBackend } from "./persistent.js";
import type { ResolvedEntry } from "../browser/shared-fs.js";
import { attemptCleanup, throwCleanupFailures } from "./storage/cleanup.js";
import {
  deleteFromHandle,
  deleteNative,
  inspectIdle,
  type IdleInspection,
} from "./storage/idle-claim.js";
import { isWorkspace } from "./storage/idle-database.js";
import { DirtyCapacityError } from "./storage/dirty-admission.js";
import { NativeUpgradeOpening } from "./storage/indexeddb-open.js";
import {
  classifyExistingDatabase,
  migrateLegacyDatabase,
  throwIncompatibleDatabase,
} from "./storage/indexeddb-migration.js";
import { restoreTree } from "./storage/persisted-tree.js";
import { IdleWalk, listIdleEntries, type IdleEntryDetails } from "./storage/idle-walk.js";
import type {
  DeleteWorkspaceOptions,
  IdleDeleteResult,
  IdleWorkspace,
  IdleWorkspaceReadOptions,
  IdleWorkspaceWalk,
  IdleWorkspaceWalkOptions,
  OpenIdleWorkspaceOptions,
  OpenIdleWorkspaceResult,
  StoredWorkspaceEntry,
  WritableIdleWorkspace,
} from "./storage/idle-workspace.js";

const MAX_READ_BYTES = 8 * 1024 * 1024;
const EMPTY_BYTES = new Uint8Array();

interface IdleView {
  readonly tree: MemFS | undefined;
  assertOpen(): void;
  details(node: Node): IdleEntryDetails;
  read(
    path: string,
    node: Extract<Node, { kind: "file" }>,
    signal?: AbortSignal,
  ): Promise<Uint8Array | undefined>;
  close(discard: boolean, failures: unknown[]): Promise<void>;
}

class IdleOwner<V extends IdleView = IdleView> implements IdleWorkspace {
  readonly status = "open";
  private readonly cursors = new Set<IdleWorkspaceWalk>();
  private closing: Promise<void> | undefined;
  private tail = Promise.resolve();
  private view: V | undefined;
  private readonly abort = () => {
    void this.close().catch(() => {});
  };

  constructor(
    readonly name: string,
    view: V,
    private readonly claim: ReturnType<IdleInspection["keepClaim"]>,
    protected readonly signal?: AbortSignal,
    autoClose = true,
  ) {
    this.view = view;
    if (autoClose) signal?.addEventListener("abort", this.abort, { once: true });
  }

  protected active(): V {
    this.signal?.throwIfAborted();
    this.claim.assertOwned();
    const view = this.view;
    if (!view) throw new Error("Idle workspace is closed");
    view.assertOpen();
    return view;
  }

  private check = (): V => {
    if (this.closing) throw new Error("Idle workspace is closed");
    return this.active();
  };

  protected run<T>(work: (view: V) => T | Promise<T>): Promise<T> {
    if (this.closing) return Promise.reject(new Error("Idle workspace is closed"));
    const result = this.tail.then(() => work(this.active()));
    this.tail = result.then(
      () => {},
      () => {},
    );
    return result;
  }

  walk(path = "/", options: IdleWorkspaceWalkOptions = {}): IdleWorkspaceWalk {
    const view = this.check();
    const cursor = new IdleWalk(
      view.tree,
      path,
      this.check,
      (node) => this.check().details(node),
      () => this.cursors.delete(cursor),
      options,
    );
    this.cursors.add(cursor);
    return cursor;
  }

  list(path: string): Promise<readonly StoredWorkspaceEntry[]> {
    return this.run(({ tree, details }) => listIdleEntries(tree, path, details));
  }

  listFiles(path: string): Promise<string[]> {
    return this.run(({ tree }) => tree?.listFiles(path) ?? []);
  }

  readFile(path: string, options: IdleWorkspaceReadOptions = {}): Promise<Uint8Array | undefined> {
    return this.run(async (view) => {
      const maxBytes = options.maxBytes ?? MAX_READ_BYTES;
      if (!Number.isSafeInteger(maxBytes) || maxBytes < 0 || maxBytes > MAX_READ_BYTES)
        throw new RangeError(`maxBytes must be an integer from 0 to ${MAX_READ_BYTES}`);
      const signal =
        this.signal && options.signal
          ? AbortSignal.any([this.signal, options.signal])
          : (this.signal ?? options.signal);
      signal?.throwIfAborted();
      const node = view.tree?.lookup(path);
      if (node?.kind !== "file") return;
      if (!(node.mode & 0o400)) throw new FilesystemError(2);
      if (view.details(node).size > maxBytes) throw new RangeError("Stored file exceeds maxBytes");
      const bytes = await view.read(path, node, signal);
      signal?.throwIfAborted();
      this.claim.assertOwned();
      return bytes;
    });
  }

  async readText(path: string): Promise<string | undefined> {
    const bytes = await this.readFile(path);
    return bytes === undefined ? undefined : new TextDecoder().decode(bytes);
  }

  evict(): Promise<IdleDeleteResult> {
    return this.removeStorage();
  }

  protected removeStorage(
    options: DeleteWorkspaceOptions = {},
    removeOpfs?: () => Promise<unknown>,
  ): Promise<IdleDeleteResult> {
    if (this.closing) return Promise.reject(new Error("Idle workspace is closed"));
    const deletion = deleteFromHandle(async (blocked) => {
      await this.finish(async () => {
        await removeOpfs?.();
        await deleteNative(this.name, blocked);
      }, options);
      return "deleted";
    });
    this.closing = deletion.settled.then(() => {});
    void this.closing.catch(() => {});
    return deletion.result;
  }

  close(): Promise<void> {
    return (this.closing ??= this.finish());
  }

  private async finish(
    remove?: () => Promise<void>,
    options?: DeleteWorkspaceOptions,
  ): Promise<void> {
    const failures: unknown[] = [];
    let connectionClosed = false;
    this.signal?.removeEventListener("abort", this.abort);
    try {
      await this.tail;
      for (const cursor of this.cursors) await cursor.close();
      await attemptCleanup(failures, async () => {
        if (remove) this.claim.assertOwned();
        options?.signal?.throwIfAborted();
        await options?.beforeDelete?.();
        options?.signal?.throwIfAborted();
      });
      await attemptCleanup(failures, async () => {
        await this.view?.close(remove !== undefined, failures);
        connectionClosed = true;
      });
      if (failures.length === 0 && remove) {
        await attemptCleanup(failures, async () => {
          this.claim.assertOwned();
          await remove();
        });
      }
    } finally {
      this.view = undefined;
      if (connectionClosed) await this.claim.release(failures);
    }
    throwCleanupFailures(failures, "Idle workspace cleanup failed");
  }
}

interface WritableView extends IdleView {
  readonly backend: PersistentBackend;
}

class WritableIdleOwner extends IdleOwner<WritableView> implements WritableIdleWorkspace {
  constructor(
    name: string,
    backend: PersistentBackend,
    claim: ReturnType<IdleInspection["keepClaim"]>,
    signal: AbortSignal | undefined,
    private readonly removeOpfs: (() => Promise<unknown>) | undefined,
  ) {
    super(name, writableView(backend), claim, signal, false);
  }

  resolvePath(path: string): Promise<ResolvedEntry | undefined> {
    return this.run(({ backend }) => {
      checkPath(path);
      const resolved = backend.fs.resolveAbsolute(path);
      if (typeof resolved === "number") throw new FilesystemError(resolved);
      if (resolved.node === undefined) return;
      const node = backend.fs.nodeForHandle(resolved.node);
      return node.kind === "symlink"
        ? { path: resolved.canonicalPath, kind: node.kind, target: node.target }
        : { path: resolved.canonicalPath, kind: node.kind };
    });
  }

  mkdirp(path: string): Promise<void> {
    return this.run(async ({ backend }) => {
      await this.mutate(backend, "mkdirp", path);
    });
  }

  writeFile(path: string, content: string | Uint8Array): Promise<void> {
    return this.run(({ backend }) => this.write(backend, path, content));
  }

  writeFiles(files: Readonly<Record<string, string | Uint8Array>>): Promise<void> {
    return this.run(async ({ backend }) => {
      for (const [path, content] of Object.entries(files)) await this.write(backend, path, content);
    });
  }

  private async write(
    backend: PersistentBackend,
    path: string,
    content: string | Uint8Array,
  ): Promise<void> {
    const bytes = typeof content === "string" ? new TextEncoder().encode(content) : content;
    await this.mutate(backend, "writeFile", path, bytes);
  }

  remove(path: string): Promise<boolean> {
    return this.run(async ({ backend }) => (await this.mutate(backend, "remove", path)) === true);
  }

  flush(): Promise<void> {
    return this.run(({ backend }) => backend.flush(undefined, this.signal));
  }

  delete(options?: DeleteWorkspaceOptions): Promise<IdleDeleteResult> {
    if (!this.removeOpfs)
      return Promise.reject(new TypeError("Full rollback requires a create-new workspace"));
    return this.removeStorage(options, this.removeOpfs);
  }

  private async mutate(
    backend: PersistentBackend,
    operation: "mkdirp" | "writeFile" | "remove",
    path: string,
    data: Uint8Array = EMPTY_BYTES,
  ): Promise<unknown> {
    checkPath(path);
    const args = [path];
    for (;;) {
      this.active();
      await backend.prepare(operation, args);
      this.active();
      try {
        return backend.execute(operation, args, data);
      } catch (error) {
        if (!(error instanceof DirtyCapacityError) || error.permanent) throw error;
        await backend.waitForDirtyCapacity(
          backend.shared.dirtyAdmission.change,
          () => this.signal?.aborted === true,
        );
      }
    }
  }
}

function checkPath(path: string): void {
  if (!path.startsWith("/") || path.includes("\0"))
    throw new FilesystemError(28, "Idle workspace writes require absolute paths");
}

function writableView(backend: PersistentBackend): WritableView {
  return {
    backend,
    tree: backend.fs,
    assertOpen() {
      if (backend.isTerminallyFailed()) throw backend.terminalFailureReason();
    },
    details(node) {
      const stat = backend.shared.stat(backend.fs.handleForNode(node));
      return stat
        ? {
            nlink: backend.fs.linkCount(node),
            size: stat.size,
            mode: stat.mode ?? node.mode,
            mtime: fileTimeMs(stat.mtime),
          }
        : treeDetails(backend.fs, node);
    },
    async read(path, _node, signal) {
      await backend.prepare("readFile", [path]);
      signal?.throwIfAborted();
      const bytes = backend.execute("readFile", [path], EMPTY_BYTES);
      if (bytes === undefined || bytes instanceof Uint8Array) return bytes;
      throw new Error("Idle workspace backend returned an invalid read");
    },
    async close(discard, failures) {
      if (!discard) {
        try {
          await backend.close();
          return;
        } catch (error) {
          failures.push(error);
        }
      }
      await backend.retireFenced({ throwOnStorageCloseError: true });
    },
  };
}

function readOnlyView(
  { storage, assertOwned }: ReturnType<typeof IndexedDBStorage.readOnlyConnection>,
  index: Awaited<ReturnType<IndexedDBStorage["load"]>>,
): IdleView {
  const keys = new Map(index?.nodes.map((node) => [node.ino, node.data]));
  const tree = index && restoreTree(index);
  return {
    tree,
    assertOpen: assertOwned,
    details: (node) => treeDetails(tree, node),
    read: async (_path, node, signal) => {
      const key = keys.get(node.ino);
      return key === undefined ? new Uint8Array() : storage.readReadonly(key, signal);
    },
    close: () => storage.close(),
  };
}

function treeDetails(tree: MemFS | undefined, node: Node): IdleEntryDetails {
  return {
    nlink: tree?.linkCount(node) ?? 0,
    mode: node.mode,
    size: nodeSize(node),
    mtime: fileTimeMs(node.mtime),
  };
}

async function openExisting(
  name: string,
  options: OpenIdleWorkspaceOptions,
  inspection: IdleInspection,
): Promise<OpenIdleWorkspaceResult<boolean>> {
  const database = await inspection.openDatabase();
  if (!database) return "missing";
  let handedOff = false;
  try {
    if (!(await isWorkspace(database))) return "missing";
    const connection = IndexedDBStorage.readOnlyConnection(database, async () => {});
    const index = await connection.storage.load(inspection.signal);
    const owner = options.writable
      ? await reopenWritable(name, options, inspection, database)
      : new IdleOwner(
          name,
          readOnlyView(connection, index),
          inspection.keepClaim(),
          options.signal,
        );
    handedOff = true;
    return owner;
  } finally {
    if (!handedOff) inspection.closeDatabase(database);
  }
}

async function reopenWritable(
  name: string,
  options: OpenIdleWorkspaceOptions,
  inspection: IdleInspection,
  database: IDBDatabase,
): Promise<WritableIdleWorkspace> {
  const { signal } = inspection;
  const format = await classifyExistingDatabase(database, false, signal);
  if (format === "incompatible") throwIncompatibleDatabase(false);
  if (format === "ready") return handoffWritable(name, options, inspection, database);
  inspection.closeDatabase(database);
  await migrateOwned(name, signal);
  const current = await inspection.openDatabase();
  if (!current) throw new Error("Workspace database disappeared during inspection");
  return handoffWritable(name, options, inspection, current);
}

async function migrateOwned(name: string, signal: AbortSignal): Promise<void> {
  const upgrade = new NativeUpgradeOpening(indexedDB, name, false, false, signal);
  try {
    const database = await upgrade.ready;
    if (database === "retry") throw new Error("Workspace database changed during migration");
    await migrateLegacyDatabase(database, false, signal);
  } finally {
    upgrade.retire();
    await upgrade.settled;
  }
}

async function handoffWritable(
  name: string,
  options: OpenIdleWorkspaceOptions,
  inspection: IdleInspection,
  database: IDBDatabase,
): Promise<WritableIdleWorkspace> {
  let backend: PersistentBackend | undefined;
  try {
    const { PersistentBackend } = await import("./persistent.js");
    const storage = await IndexedDBStorage.claimedConnection(database, inspection.signal);
    backend = await PersistentBackend.open(storage, { intervalMs: 0, signal: inspection.signal });
    const owner = new WritableIdleOwner(
      name,
      backend,
      inspection.keepClaim(),
      options.signal,
      options.create === "new" ? async () => inspection.opfs?.remove() : undefined,
    );
    return owner;
  } catch (error) {
    try {
      await backend?.retireFenced({ throwOnStorageCloseError: true });
    } finally {
      inspection.closeDatabase(database);
    }
    throw error;
  }
}

async function openNew(
  name: string,
  options: OpenIdleWorkspaceOptions,
  inspection: IdleInspection,
): Promise<OpenIdleWorkspaceResult<true>> {
  const existing = await inspection.openDatabase();
  if (existing) {
    inspection.closeDatabase(existing);
    return "exists";
  }
  if (await inspection.opfs?.exists()) return "exists";
  const creation = new NativeUpgradeOpening(indexedDB, name, false, true, inspection.signal);
  let handedOff = false;
  try {
    const database = await creation.ready;
    if (database === "retry" || !creation.created) return "exists";
    const owner = await handoffWritable(name, options, inspection, database);
    handedOff = true;
    return owner;
  } catch (error) {
    if (!(error instanceof VfsError)) inspection.failOpening(error);
    throw error;
  } finally {
    if (!handedOff) {
      creation.retire();
      await creation.settled;
      if (creation.created) await deleteNative(name);
    }
  }
}

export function openIdle(
  name: string,
  options: OpenIdleWorkspaceOptions,
): Promise<OpenIdleWorkspaceResult<boolean>> {
  return inspectIdle(name, options.writable ? "all" : "indexeddb", options, async (inspection) => {
    try {
      return options.create === "new"
        ? await openNew(name, options, inspection)
        : await openExisting(name, options, inspection);
    } catch (error) {
      if (error instanceof VfsError) return { status: "unreadable", error } as const;
      throw error;
    }
  });
}
