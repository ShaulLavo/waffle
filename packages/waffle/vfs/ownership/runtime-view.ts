import { encodeBytePath } from "../bytes.js";
import { Errno, VfsErrnoError, isVfsErrnoError } from "../errno.js";
import type { VfsEngine } from "../engine.js";
import type { VfsRootedFilesystem } from "../rooted.js";
import { VfsOwnerLostError } from "../transport/lane-layout.js";
import type { LaneSupervisor } from "../transport/supervisor.js";
import type { BytePath, CallerContext, DirectoryEntry, EntryVersion, PathStat } from "../types.js";

export interface RuntimeViewScope {
  readonly viewId: string;
  readonly rootPath: BytePath;
  readonly readOnly: boolean;
  readonly caller: CallerContext;
  readonly absoluteSymlinks?: "in-root" | "reject";
}

type ViewRequest =
  | {
      readonly id: number;
      readonly kind: "stat";
      readonly path: Uint8Array;
      readonly follow: boolean;
    }
  | {
      readonly id: number;
      readonly kind: "readFile";
      readonly path: Uint8Array;
      readonly maxBytes?: number;
    }
  | {
      readonly id: number;
      readonly kind: "readdir";
      readonly path: Uint8Array;
      readonly limit?: number;
    }
  | {
      readonly id: number;
      readonly kind: "mkdir";
      readonly path: Uint8Array;
      readonly mode?: number;
    }
  | { readonly id: number; readonly kind: "unlink"; readonly path: Uint8Array }
  | {
      readonly id: number;
      readonly kind: "writeFile";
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

/**
 * Host/kernel endpoint issuing scoped RuntimeView MessagePorts (Spec Section 9.2):
 * - Views share the single owner's namespaces under explicit capability scope (rootPath, readOnly, caller).
 * - Reload or owner termination immediately revokes all active view ports (OWNER_LOST).
 * - Views/popouts never elect an owner or spawn a second kernel.
 */
export class RuntimeViewHost {
  private readonly views = new Map<
    string,
    { readonly port: MessagePort; readonly rooted: VfsRootedFilesystem }
  >();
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
    const rooted = await this.engine.openRoot(
      scope.rootPath,
      { absoluteSymlinks: scope.absoluteSymlinks ?? "reject" },
      scope.caller,
    );
    const ch = new MessageChannel();
    const record = { port: ch.port1, rooted };
    this.views.set(scope.viewId, record);

    ch.port1.onmessage = (ev: MessageEvent) => {
      void this.handleRequest(scope, record, ev.data as ViewRequest);
    };
    return { clientPort: ch.port2 };
  }

  async revokeView(viewId: string): Promise<void> {
    const rec = this.views.get(viewId);
    if (!rec) return;
    this.views.delete(viewId);
    try {
      rec.port.postMessage({
        kind: "revoked",
        message: "RuntimeView grant revoked or owner terminated",
      } satisfies ViewResponse);
    } catch {}
    rec.port.close();
    await rec.rooted.close().catch(() => {});
  }

  async revokeAll(): Promise<void> {
    for (const id of Array.from(this.views.keys())) {
      await this.revokeView(id);
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.unsubTerminate();
    await this.revokeAll();
  }

  private async handleRequest(
    scope: RuntimeViewScope,
    rec: { readonly port: MessagePort; readonly rooted: VfsRootedFilesystem },
    req: ViewRequest,
  ): Promise<void> {
    if (this.closed || this.supervisor.isTerminated || !this.views.has(scope.viewId)) {
      rec.port.postMessage({
        kind: "error",
        id: req.id,
        ownerLost: true,
        errno: Errno.EIO,
        message: "RuntimeView grant expired or owner terminated",
      } satisfies ViewResponse);
      return;
    }
    try {
      const result = await this.executeScoped(scope, rec.rooted, req);
      rec.port.postMessage({ kind: "ok", id: req.id, result } satisfies ViewResponse);
    } catch (err) {
      const errno = isVfsErrnoError(err) ? err.errno : Errno.EIO;
      rec.port.postMessage({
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
      case "stat":
        return rooted.stat(req.path, { follow: req.follow });
      case "readFile":
        return rooted.readFile(
          req.path,
          req.maxBytes !== undefined ? { maxBytes: req.maxBytes } : {},
        );
      case "readdir":
        return collectLimitedEntries(rooted, req.path, req.limit ?? 256);
      case "mkdir":
        if (scope.readOnly) throw new VfsErrnoError(Errno.EROFS, "RuntimeView is read-only");
        await rooted.mkdir(req.path, req.mode !== undefined ? { mode: req.mode } : {});
        return true;
      case "unlink":
        if (scope.readOnly) throw new VfsErrnoError(Errno.EROFS, "RuntimeView is read-only");
        return rooted.unlink(req.path);
      case "writeFile": {
        if (scope.readOnly) throw new VfsErrnoError(Errno.EROFS, "RuntimeView is read-only");
        const fd = await rooted.open(req.path, { access: "write", create: true, truncate: true });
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

/** Client-side handle attached to a scoped RuntimeView MessagePort (popout/iframe/worker). */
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
      kind: "stat",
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
      kind: "readFile",
      path: encodeBytePath(path),
      ...(maxBytes !== undefined ? { maxBytes } : {}),
    }) as Promise<{ readonly bytes: Uint8Array; readonly version: EntryVersion }>;
  }

  readdir(path: BytePath, limit?: number): Promise<readonly DirectoryEntry[]> {
    return this.call({
      id: 0,
      kind: "readdir",
      path: encodeBytePath(path),
      ...(limit !== undefined ? { limit } : {}),
    }) as Promise<readonly DirectoryEntry[]>;
  }

  mkdir(path: BytePath, mode?: number): Promise<void> {
    return this.call({
      id: 0,
      kind: "mkdir",
      path: encodeBytePath(path),
      ...(mode !== undefined ? { mode } : {}),
    }).then(() => undefined);
  }

  unlink(path: BytePath): Promise<boolean> {
    return this.call({ id: 0, kind: "unlink", path: encodeBytePath(path) }) as Promise<boolean>;
  }

  writeFile(path: BytePath, bytes: Uint8Array): Promise<void> {
    return this.call({
      id: 0,
      kind: "writeFile",
      path: encodeBytePath(path),
      bytes: new Uint8Array(bytes),
    }).then(() => undefined);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const [id, entry] of this.pending) {
      this.pending.delete(id);
      entry.reject(new VfsOwnerLostError("RuntimeView client closed"));
    }
    this.port.close();
  }

  private call(req: ViewRequest): Promise<unknown> {
    if (this.closed) return Promise.reject(new VfsOwnerLostError("RuntimeView client closed"));
    const id = this.nextId++;
    return new Promise<unknown>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.port.postMessage({ ...req, id });
    });
  }
}
