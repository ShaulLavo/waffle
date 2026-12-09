import { encodeBytePath } from "../bytes.js";
import { Errno, VfsErrnoError, isVfsErrnoError } from "../errno.js";
import type { VfsEngine } from "../engine.js";
import type { VfsRootedFilesystem } from "../rooted.js";
import { VfsOwnerLostError } from "../transport/lane-layout.js";
import type { LaneSupervisor } from "../transport/supervisor.js";
import type {
  BytePath,
  CallerContext,
  DirectoryEntry,
  EntryVersion,
  PathStat,
  UnlinkOptions,
} from "../types.js";
import { OpenAccess } from "../../core/open-access.js";

export interface RuntimeViewScope {
  readonly viewId: string;
  readonly rootPath: BytePath;
  readonly readOnly: boolean;
  readonly caller: CallerContext;
  readonly absoluteSymlinks?: "in-root" | "reject";
}

const ViewRequestKind = {
  STAT: "stat",
  READ_FILE: "readFile",
  READDIR: "readdir",
  MKDIR: "mkdir",
  UNLINK: "unlink",
  WRITE_FILE: "writeFile",
} as const;

type ViewRequest =
  | {
      readonly id: number;
      readonly kind: typeof ViewRequestKind.STAT;
      readonly path: Uint8Array;
      readonly follow: boolean;
    }
  | {
      readonly id: number;
      readonly kind: typeof ViewRequestKind.READ_FILE;
      readonly path: Uint8Array;
      readonly maxBytes?: number;
    }
  | {
      readonly id: number;
      readonly kind: typeof ViewRequestKind.READDIR;
      readonly path: Uint8Array;
      readonly limit?: number;
    }
  | {
      readonly id: number;
      readonly kind: typeof ViewRequestKind.MKDIR;
      readonly path: Uint8Array;
      readonly mode?: number;
    }
  | {
      readonly id: number;
      readonly kind: typeof ViewRequestKind.UNLINK;
      readonly path: Uint8Array;
      readonly options?: UnlinkOptions;
    }
  | {
      readonly id: number;
      readonly kind: typeof ViewRequestKind.WRITE_FILE;
      readonly path: Uint8Array;
      readonly bytes: Uint8Array;
    };

type ViewResponse =
  | { readonly kind: "ok"; readonly id: number; readonly result: unknown }
  | {
      readonly kind: "error";
      readonly id: number;
      readonly ownerLost?: boolean;
      readonly errno: number;
      readonly message: string;
    }
  | { readonly kind: "revoked"; readonly message: string };

interface ScopedViewRecord {
  readonly viewId: string;
  readonly ownsRoot: boolean;
  revoked: boolean;
  port: MessagePort | undefined;
  rooted: VfsRootedFilesystem | undefined;
}

/**
 * Host/kernel endpoint issuing scoped RuntimeView MessagePorts (Spec Section 9.2):
 * - Synchronously reserves view IDs before awaiting `openRoot()` so concurrent opens or
 *   revocation/shutdown sweeps can never leak or overwrite a grant.
 * - Checks admission and completion by record identity (`this.views.get(id) === rec`).
 */
export class RuntimeViewHost {
  private readonly views = new Map<string, ScopedViewRecord>();
  /** View requests still executing; `revokeAll` joins them. */
  private readonly inFlight = new Set<Promise<void>>();
  private readonly unsubTerminate: () => void;
  private closed = false;

  constructor(
    private readonly engine: VfsEngine,
    private readonly supervisor: LaneSupervisor,
  ) {
    this.unsubTerminate = this.supervisor.onTerminate(() => {
      void this.revokeAll();
    });
  }

  /** Issue a scoped MessagePort pair; caller transfers `clientPort` to the popout/view. */
  async openScopedView(scope: RuntimeViewScope): Promise<{ readonly clientPort: MessagePort }> {
    if (this.closed || this.supervisor.isTerminated) {
      throw new VfsOwnerLostError("Owner epoch is closed; cannot open RuntimeView");
    }
    if (this.views.has(scope.viewId)) {
      throw new VfsErrnoError(Errno.EEXIST, `RuntimeView ${scope.viewId} already open`);
    }
    // Synchronously reserve the view identity BEFORE awaiting openRoot()!
    const record: ScopedViewRecord = {
      viewId: scope.viewId,
      ownsRoot: true,
      revoked: false,
      port: undefined,
      rooted: undefined,
    };
    this.views.set(scope.viewId, record);

    let rooted: VfsRootedFilesystem;
    try {
      rooted = await this.engine.openRoot(
        scope.rootPath,
        { absoluteSymlinks: scope.absoluteSymlinks ?? "reject" },
        scope.caller,
      );
    } catch (err) {
      if (this.views.get(scope.viewId) === record) this.views.delete(scope.viewId);
      throw err;
    }

    // Revalidate liveness and record identity AFTER await; close root if revoked/closed mid-open!
    if (
      this.closed ||
      this.supervisor.isTerminated ||
      record.revoked ||
      this.views.get(scope.viewId) !== record
    ) {
      if (this.views.get(scope.viewId) === record) this.views.delete(scope.viewId);
      await rooted.close().catch(() => {});
      throw new VfsOwnerLostError("RuntimeView revoked or owner closed during creation");
    }

    const ch = new MessageChannel();
    record.port = ch.port1;
    record.rooted = rooted;
    ch.port1.onmessage = (ev: MessageEvent) => {
      this.serve(scope, record, ev.data as ViewRequest);
    };
    return { clientPort: ch.port2 };
  }

  /**
   * Bind a scoped MessagePort DIRECTLY to an existing owner-issued `VfsRootedFilesystem`
   * capability without re-resolving any path string (Spec §12). Revoking the view closes only
   * the port; closing the granted root must call `revokeView(viewId)`.
   */
  openScopedViewFromRoot(
    viewId: string,
    rooted: VfsRootedFilesystem,
    options: { readonly readOnly: boolean; readonly caller: CallerContext },
  ): { readonly clientPort: MessagePort } {
    if (this.closed || this.supervisor.isTerminated) {
      throw new VfsOwnerLostError("Owner epoch is closed; cannot open RuntimeView");
    }
    if (this.views.has(viewId)) {
      throw new VfsErrnoError(Errno.EEXIST, `RuntimeView ${viewId} already open`);
    }
    const ch = new MessageChannel();
    const record: ScopedViewRecord = {
      viewId,
      ownsRoot: false,
      revoked: false,
      port: ch.port1,
      rooted,
    };
    this.views.set(viewId, record);
    const scope: RuntimeViewScope = {
      viewId,
      rootPath: "",
      readOnly: options.readOnly,
      caller: options.caller,
    };
    ch.port1.onmessage = (ev: MessageEvent) => {
      this.serve(scope, record, ev.data as ViewRequest);
    };
    return { clientPort: ch.port2 };
  }

  async revokeView(viewId: string): Promise<void> {
    const rec = this.views.get(viewId);
    if (!rec) return;
    rec.revoked = true;
    this.views.delete(viewId);
    if (rec.port) {
      try {
        rec.port.postMessage({
          kind: "revoked",
          message: "RuntimeView grant revoked or owner terminated",
        } satisfies ViewResponse);
      } catch {}
      rec.port.onmessage = null;
      rec.port.close();
    }
    if (rec.rooted && rec.ownsRoot) {
      await rec.rooted.close().catch(() => {});
    }
  }

  /** Revoke every view, then join the requests they were executing: none can mutate after. */
  async revokeAll(): Promise<void> {
    for (const id of Array.from(this.views.keys())) {
      await this.revokeView(id);
    }
    while (this.inFlight.size > 0) await Promise.allSettled(Array.from(this.inFlight));
  }

  private serve(scope: RuntimeViewScope, rec: ScopedViewRecord, req: ViewRequest): void {
    const task = this.handleRequest(scope, rec, req);
    this.inFlight.add(task);
    void task.finally(() => this.inFlight.delete(task));
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.unsubTerminate();
    await this.revokeAll();
  }

  private isRecordLive(rec: ScopedViewRecord): boolean {
    return (
      !this.closed &&
      !this.supervisor.isTerminated &&
      !rec.revoked &&
      this.views.get(rec.viewId) === rec &&
      rec.port !== undefined &&
      rec.rooted !== undefined
    );
  }

  private async handleRequest(
    scope: RuntimeViewScope,
    rec: ScopedViewRecord,
    req: ViewRequest,
  ): Promise<void> {
    const port = rec.port;
    const rooted = rec.rooted;
    if (!this.isRecordLive(rec) || !port || !rooted) {
      try {
        port?.postMessage({
          kind: "error",
          id: req.id,
          ownerLost: true,
          errno: Errno.EIO,
          message: "RuntimeView grant expired or owner terminated",
        } satisfies ViewResponse);
      } catch {}
      return;
    }
    try {
      const result = await this.executeScoped(scope, rooted, req);
      if (!this.isRecordLive(rec)) return;
      port.postMessage({ kind: "ok", id: req.id, result } satisfies ViewResponse);
    } catch (err) {
      if (!this.isRecordLive(rec)) return;
      const errno = isVfsErrnoError(err) ? err.errno : Errno.EIO;
      port.postMessage({
        kind: "error",
        id: req.id,
        errno,
        message: err instanceof Error ? err.message : String(err),
      } satisfies ViewResponse);
    }
  }

  private async executeScoped(
    scope: RuntimeViewScope,
    rooted: VfsRootedFilesystem,
    req: ViewRequest,
  ): Promise<unknown> {
    switch (req.kind) {
      case ViewRequestKind.STAT:
        return rooted.stat(req.path, { follow: req.follow });
      case ViewRequestKind.READ_FILE:
        return rooted.readFile(
          req.path,
          req.maxBytes !== undefined ? { maxBytes: req.maxBytes } : {},
        );
      case ViewRequestKind.READDIR:
        return collectLimitedEntries(rooted, req.path, req.limit ?? 256);
      case ViewRequestKind.MKDIR:
        if (scope.readOnly) throw new VfsErrnoError(Errno.EROFS, "RuntimeView is read-only");
        await rooted.mkdir(req.path, req.mode !== undefined ? { mode: req.mode } : {});
        return true;
      case ViewRequestKind.UNLINK:
        if (scope.readOnly) throw new VfsErrnoError(Errno.EROFS, "RuntimeView is read-only");
        return rooted.unlink(req.path, req.options);
      case ViewRequestKind.WRITE_FILE: {
        if (scope.readOnly) throw new VfsErrnoError(Errno.EROFS, "RuntimeView is read-only");
        const fd = await rooted.open(req.path, {
          access: OpenAccess.WRITE,
          create: true,
          truncate: true,
        });
        try {
          await fd.write(req.bytes);
        } finally {
          await fd.close();
        }
        return true;
      }
    }
  }
}

async function collectLimitedEntries(
  rooted: VfsRootedFilesystem,
  path: BytePath,
  limit: number,
): Promise<readonly DirectoryEntry[]> {
  const entries: DirectoryEntry[] = [];
  for await (const page of rooted.readdir(path, { pageEntries: limit })) {
    const room = limit - entries.length;
    if (room <= 0) break;
    entries.push(...(page.length > room ? page.slice(0, room) : page));
    if (entries.length >= limit) break;
  }
  return entries;
}

/** Client-side handle attached to a scoped RuntimeView MessagePort (popout/iframe/worker). */
export class RuntimeViewClient {
  private readonly pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (err: Error) => void }
  >();
  private nextId = 1;
  private closed = false;

  constructor(private readonly port: MessagePort) {
    this.port.onmessage = (ev: MessageEvent) => {
      const res = ev.data as ViewResponse;
      if (res.kind === "revoked") {
        this.closed = true;
        for (const [id, entry] of this.pending) {
          this.pending.delete(id);
          entry.reject(new VfsOwnerLostError(res.message));
        }
        this.port.close();
        return;
      }
      const entry = this.pending.get(res.id);
      if (!entry) return;
      this.pending.delete(res.id);
      if (res.kind === "ok") {
        entry.resolve(res.result);
        return;
      }
      if (res.ownerLost) {
        entry.reject(new VfsOwnerLostError(res.message));
        return;
      }
      entry.reject(new VfsErrnoError(res.errno as never, res.message));
    };
  }

  stat(path: BytePath, follow = true): Promise<PathStat> {
    return this.call({
      id: 0,
      kind: ViewRequestKind.STAT,
      path: encodeBytePath(path),
      follow,
    }) as Promise<PathStat>;
  }

  readFile(
    path: BytePath,
    maxBytes?: number,
  ): Promise<{ readonly bytes: Uint8Array; readonly version: EntryVersion }> {
    return this.call({
      id: 0,
      kind: ViewRequestKind.READ_FILE,
      path: encodeBytePath(path),
      ...(maxBytes !== undefined ? { maxBytes } : {}),
    }) as Promise<{ readonly bytes: Uint8Array; readonly version: EntryVersion }>;
  }

  readdir(path: BytePath, limit?: number): Promise<readonly DirectoryEntry[]> {
    return this.call({
      id: 0,
      kind: ViewRequestKind.READDIR,
      path: encodeBytePath(path),
      ...(limit !== undefined ? { limit } : {}),
    }) as Promise<readonly DirectoryEntry[]>;
  }

  mkdir(path: BytePath, mode?: number): Promise<boolean> {
    return this.call({
      id: 0,
      kind: ViewRequestKind.MKDIR,
      path: encodeBytePath(path),
      ...(mode !== undefined ? { mode } : {}),
    }) as Promise<boolean>;
  }

  unlink(path: BytePath, options?: UnlinkOptions): Promise<boolean> {
    return this.call({
      id: 0,
      kind: ViewRequestKind.UNLINK,
      path: encodeBytePath(path),
      ...(options !== undefined ? { options } : {}),
    }) as Promise<boolean>;
  }

  writeFile(path: BytePath, bytes: Uint8Array): Promise<boolean> {
    return this.call({
      id: 0,
      kind: ViewRequestKind.WRITE_FILE,
      path: encodeBytePath(path),
      bytes: new Uint8Array(bytes),
    }) as Promise<boolean>;
  }

  close(): void {
    this.closed = true;
    for (const [id, entry] of this.pending) {
      this.pending.delete(id);
      entry.reject(new VfsOwnerLostError("RuntimeView client closed"));
    }
    this.port.close();
  }

  private call(req: ViewRequest): Promise<unknown> {
    if (this.closed) {
      return Promise.reject(new VfsOwnerLostError("RuntimeView is closed or revoked"));
    }
    const id = this.nextId++;
    const wire = { ...req, id };
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.port.postMessage(wire);
    });
  }
}
