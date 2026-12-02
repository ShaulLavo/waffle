import { decodePathBytes } from "../../core/path-bytes.js";
import { encodeBytePath } from "../bytes.js";
import { DevfsDriver } from "../devfs.js";
import { DiskfsDriver } from "../diskfs/engine.js";
import { VfsEngine } from "../engine.js";
import { realpathAt } from "../engine-wasi-ops.js";
import { validateRenameTrailingSlash } from "../engine-helpers.js";
import { Errno, VfsErrnoError, isVfsErrnoError } from "../errno.js";
import { KernelProcessTable } from "../kernel/process-table.js";
import { ProcfsDriver } from "../procfs.js";
import { TmpfsBudget, TmpfsDriver } from "../tmpfs.js";
import { VfsKernelDispatcher } from "../transport/kernel-dispatcher.js";
import { LaneSupervisor } from "../transport/supervisor.js";
import { ROOT_CALLER, type CallerContext, type PathStat } from "../types.js";
import { rejectLegacyIndexedDbWorkspace, rejectLegacyOpfsWorkspace } from "./legacy-format.js";
import {
  UnsupportedFormatError,
  type HostResolvedPath,
  type HostWatchNotification,
  type KernelWorkerInitConfig,
  type KernelWorkerMountConfig,
  type KernelWorkerRequest,
  type KernelWorkerResponse,
} from "./protocol.js";
import { SocketScopeRegistry } from "./socket-scopes.js";

const DEFAULT_GUEST_UID = 1000;
const DEFAULT_GUEST_GID = 1000;
const HOST_CREATE_CALLER: CallerContext = {
  uid: DEFAULT_GUEST_UID,
  gid: DEFAULT_GUEST_GID,
  groups: [],
  pid: 1,
  umask: 0,
};

interface WorkerMessageScope {
  onmessage: ((event: MessageEvent) => void) | null;
  postMessage(message: unknown, transfer?: Transferable[]): void;
}

interface MountedDiskHandle {
  readonly driver: DiskfsDriver;
  readonly closeDisk: () => Promise<void>;
}

/**
 * Authoritative single-owner VFS Kernel Worker runtime (Spec Sections 3, 9, 10, 14 Phase 5).
 * Owns one `VfsEngine`, one `VfsSupervisor`, one `VfsKernelDispatcher`, and all mounted disks
 * (isolating OPFS sync access handles inside sibling `opfs-io-worker.ts`).
 */
export class VfsKernelWorkerHost {
  private readonly engine: VfsEngine;
  private readonly supervisor: LaneSupervisor;
  private readonly processTable: KernelProcessTable;
  private readonly dispatcher: VfsKernelDispatcher;
  private readonly socketScopes: SocketScopeRegistry;
  private readonly tmpfsBudget = new TmpfsBudget(512 * 1024 * 1024);
  private readonly mountedDisks: MountedDiskHandle[] = [];
  private readonly ioWorkers: Worker[] = [];
  private readonly hostWatches = new Map<number, AbortController>();
  private nextHostWatchId = 1;
  private readonly emitEvent: ((msg: HostWatchNotification) => void) | undefined;
  private readonly unsubAutoSync: () => void;
  private bgSyncTimer: ReturnType<typeof setTimeout> | undefined;
  private initialized = false;
  private initPromise: Promise<void> | undefined;
  private disposed = false;

  constructor(emitEvent?: (msg: HostWatchNotification) => void) {
    this.emitEvent = emitEvent;
    this.engine = new VfsEngine({ tmpfsBudget: this.tmpfsBudget });
    this.supervisor = new LaneSupervisor();
    this.processTable = new KernelProcessTable(this.engine);
    this.dispatcher = new VfsKernelDispatcher(this.engine, this.supervisor, {
      processTable: this.processTable,
      useWaitAsyncDoorbell: true,
    });
    this.socketScopes = new SocketScopeRegistry(this.engine, this.processTable);
    this.unsubAutoSync = this.engine.onNamespaceChange(() => {
      this.scheduleBackgroundSync();
    });
  }

  private scheduleBackgroundSync(): void {
    if (this.disposed || !this.initialized || this.mountedDisks.length === 0) return;
    if (this.bgSyncTimer !== undefined) clearTimeout(this.bgSyncTimer);
    this.bgSyncTimer = setTimeout(() => {
      this.bgSyncTimer = undefined;
      if (this.disposed || this.mountedDisks.length === 0) return;
      void this.engine.syncAll().catch(() => {});
    }, 40);
  }

  async handleRequest(
    req: KernelWorkerRequest,
  ): Promise<{ readonly response: KernelWorkerResponse; readonly transfer?: Transferable[] }> {
    try {
      return await this.dispatchRequest(req);
    } catch (err) {
      return { response: formatErrorResponse(req.id, err) };
    }
  }

  private async dispatchRequest(
    req: KernelWorkerRequest,
  ): Promise<{ readonly response: KernelWorkerResponse; readonly transfer?: Transferable[] }> {
    if (req.type === "init") {
      this.initPromise = this.init(req.config);
      await this.initPromise;
      return { response: { id: req.id, ok: true } };
    }
    if (req.type === "dispose") {
      await this.dispose();
      return { response: { id: req.id, ok: true } };
    }
    if (!this.initialized && this.initPromise) {
      await this.initPromise;
    }
    if (!this.initialized || this.disposed) {
      throw new VfsErrnoError(Errno.EBADF, "VFS Kernel Worker is not active");
    }
    switch (req.type) {
      case "admitLane":
        return this.admitLane(req.id, req.pid, req.caller);
      case "attachLane": {
        const admitted = this.supervisor.registerExternalLane(req.laneId, req.sab);
        const laneCaller: CallerContext = { ...(req.caller ?? ROOT_CALLER), pid: req.pid };
        this.dispatcher.attachLane(admitted.view, req.doorbellPort, { caller: laneCaller });
        return { response: { id: req.id, ok: true } };
      }
      case "detachLane":
        this.supervisor.releaseLane(req.laneId);
        return { response: { id: req.id, ok: true } };
      case "exitProcess":
        await this.processTable.exitProcess(req.pid);
        return { response: { id: req.id, ok: true } };
      case "stat": {
        const st = await this.engine.statPath(encodeBytePath(req.path), {
          follow: req.follow ?? true,
        });
        return { response: { id: req.id, ok: true, result: st } };
      }
      case "readFile": {
        const bytes = await this.readWholeFile(req.path, req.maxBytes);
        return { response: { id: req.id, ok: true, result: bytes } };
      }
      case "writeFile": {
        await this.writeWholeFile(
          req.path,
          req.bytes,
          req.durable ?? false,
          req.mode ?? 0o644,
          req.exclusive ?? false,
        );
        return { response: { id: req.id, ok: true } };
      }
      case "mkdir": {
        await this.mkdirPath(req.path, req.recursive ?? false, req.mode ?? 0o755);
        return { response: { id: req.id, ok: true } };
      }
      case "unlink": {
        await this.unlinkPath(req.path);
        return { response: { id: req.id, ok: true } };
      }
      case "rmdir": {
        await this.rmdirPath(req.path);
        return { response: { id: req.id, ok: true } };
      }
      case "remove": {
        await this.removePath(req.path, req.recursive ?? false, req.ifContent);
        return { response: { id: req.id, ok: true } };
      }
      case "rename": {
        await this.renamePath(req.from, req.to);
        return { response: { id: req.id, ok: true } };
      }
      case "readdir": {
        const entries = await this.readdirPath(req.path);
        return { response: { id: req.id, ok: true, result: entries } };
      }
      case "listFiles": {
        const files = await this.listFilesRecursive(req.path);
        return { response: { id: req.id, ok: true, result: files } };
      }
      case "readlink": {
        const target = await this.readlinkPath(req.path);
        return { response: { id: req.id, ok: true, result: target } };
      }
      case "resolvePath": {
        const resolved = await this.resolvePath(req.path);
        return { response: { id: req.id, ok: true, result: resolved } };
      }
      case "symlink": {
        await this.symlinkPath(req.target, req.path);
        return { response: { id: req.id, ok: true } };
      }
      case "watchOpen": {
        const watchId = await this.openHostWatch(req.path, req.recursive ?? true);
        return { response: { id: req.id, ok: true, result: watchId } };
      }
      case "watchClose": {
        this.closeHostWatch(req.watchId);
        return { response: { id: req.id, ok: true } };
      }
      case "discardFd": {
        await this.dispatcher.discardExportedFd(req.transferId);
        return { response: { id: req.id, ok: true } };
      }
      case "readExportedFd": {
        const bytes = await this.dispatcher.readExportedFd(req.transferId, req.offset, req.length);
        return { response: { id: req.id, ok: true, result: bytes } };
      }
      case "writeExportedFd": {
        const res = await this.dispatcher.writeExportedFd(
          req.transferId,
          req.offset,
          req.bytes,
          req.append,
        );
        return { response: { id: req.id, ok: true, result: res } };
      }
      case "bindSocketPath": {
        const created = await this.engine.createSocketNode(encodeBytePath(req.path), ROOT_CALLER);
        return { response: { id: req.id, ok: true, result: Number(created.ino) } };
      }
      case "connectSocketPath": {
        const resolved = await this.engine.resolveSocketNode(encodeBytePath(req.path), ROOT_CALLER);
        return { response: { id: req.id, ok: true, result: Number(resolved.ino) } };
      }
      case "unbindSocketPath": {
        await this.unbindSocketPath(req.path, req.expectedIno);
        return { response: { id: req.id, ok: true } };
      }
      case "openDirHandle": {
        const result = await this.socketScopes.openDirHandle(req.path);
        return { response: { id: req.id, ok: true, result } };
      }
      case "closeDirHandle": {
        await this.socketScopes.closeDirHandle(req.handle);
        return { response: { id: req.id, ok: true } };
      }
      case "openSocketScope": {
        const result = await this.socketScopes.openScope(req.pid, req.dirHandle, req.caller);
        return { response: { id: req.id, ok: true, result } };
      }
      case "scopeBindSocket": {
        const result = await this.socketScopes.bind(req.scopeId, req.path);
        return { response: { id: req.id, ok: true, result } };
      }
      case "scopeConnectSocket": {
        const result = await this.socketScopes.connect(req.scopeId, req.path);
        return { response: { id: req.id, ok: true, result } };
      }
      case "scopeUnbindSocket": {
        const result = await this.socketScopes.unbind(req.scopeId, req.bindingId, req.unlink);
        return { response: { id: req.id, ok: true, result } };
      }
      case "closeSocketScope": {
        await this.socketScopes.closeScope(req.scopeId);
        return { response: { id: req.id, ok: true } };
      }
      case "sync": {
        await this.engine.syncAll();
        return { response: { id: req.id, ok: true } };
      }
    }
  }

  private async init(config: KernelWorkerInitConfig): Promise<void> {
    if (this.initialized)
      throw new VfsErrnoError(Errno.EBUSY, "VFS Kernel Worker already initialized");
    const mounts = config.mounts.length > 0 ? config.mounts : defaultMounts();
    for (const spec of mounts) {
      await this.mountOne(spec, config);
    }
    if (!mounts.some((m) => m.at === "/tmp")) {
      await this.mkdirPath("/tmp", true, 0o1777).catch(() => {});
    }
    this.initialized = true;
  }

  private async mountOne(
    spec: KernelWorkerMountConfig,
    config: KernelWorkerInitConfig,
  ): Promise<void> {
    if (spec.type === "tmpfs") {
      const driver = new TmpfsDriver({
        volumeId: `tmpfs:${spec.at}`,
        budget: this.tmpfsBudget,
        uid: DEFAULT_GUEST_UID,
        gid: DEFAULT_GUEST_GID,
        ...(spec.maxBytes !== undefined ? { maxBytes: spec.maxBytes } : {}),
        ...(spec.rootMode !== undefined ? { rootMode: spec.rootMode } : {}),
        ...(spec.allowSharedMapping !== undefined
          ? { allowSharedMapping: spec.allowSharedMapping }
          : {}),
      });
      await this.engine.mount({
        at: spec.at,
        driver,
        type: "tmpfs",
        createMountPoint: spec.createMountPoint ?? spec.at !== "/",
      });
      return;
    }
    if (spec.type === "procfs") {
      await this.engine.mount({
        at: spec.at,
        driver: new ProcfsDriver(this.processTable.createProcfsHooks()),
        type: "procfs",
        createMountPoint: spec.createMountPoint ?? true,
      });
      return;
    }
    if (spec.type === "devfs") {
      await this.engine.mount({
        at: spec.at,
        driver: new DevfsDriver(),
        type: "devfs",
        createMountPoint: spec.createMountPoint ?? true,
      });
      return;
    }
    await this.mountDiskfs(spec, config);
  }

  private async mountDiskfs(
    spec: KernelWorkerMountConfig,
    config: KernelWorkerInitConfig,
  ): Promise<void> {
    const workspace = spec.workspace ?? "waffle-workspace";
    const backend = spec.backend ?? "opfs";
    if (backend === "indexeddb") {
      const dbName = `waffle-diskfs-${workspace}`;
      await rejectLegacyIndexedDbWorkspace(workspace, dbName);
      const { IndexedDbExtentDisk } = await import("../diskfs/idb-disk.js");
      const disk = await IndexedDbExtentDisk.open({
        workspaceId: workspace,
        dbName,
        create: !spec.readOnly,
        ...(spec.readOnly !== undefined ? { readOnly: spec.readOnly } : {}),
        ...(config.onBusy !== undefined ? { onBusy: config.onBusy } : {}),
      });
      const driver = await DiskfsDriver.open(disk, {
        volumeId: `diskfs:${workspace}`,
        formatIfEmpty: !spec.readOnly,
        uid: DEFAULT_GUEST_UID,
        gid: DEFAULT_GUEST_GID,
      });
      this.mountedDisks.push({ driver, closeDisk: () => disk.close() });
      await this.engine.mount({
        at: spec.at,
        driver,
        type: "diskfs",
        readOnly: spec.readOnly ?? false,
        createMountPoint: spec.createMountPoint ?? spec.at !== "/",
      });
      return;
    }
    await rejectLegacyOpfsWorkspace(workspace);
    const { OpfsExtentDisk } = await import("../diskfs/opfs-disk.js");
    let port: MessagePort;
    if (spec.opfsPort) {
      port = spec.opfsPort;
    } else {
      const selfHref =
        typeof globalThis.location !== "undefined" && globalThis.location?.href
          ? new URL("#opfs-io", globalThis.location.href).href
          : new URL("../diskfs/opfs-io-worker.ts", import.meta.url).href;
      const ioWorkerUrl = config.opfsIoWorkerUrl ?? selfHref;
      const ioWorker = new Worker(ioWorkerUrl, { type: "module", name: "waffle-opfs-io" });
      this.ioWorkers.push(ioWorker);
      const channel = new MessageChannel();
      ioWorker.postMessage({ type: "attach-port", port: channel.port2 }, [channel.port2]);
      port = channel.port1;
    }
    const disk = await OpfsExtentDisk.open({
      port,
      dirName: workspace,
      incarnation: 1,
      create: !spec.readOnly,
      ...(spec.readOnly !== undefined ? { readOnly: spec.readOnly } : {}),
    });
    const driver = await DiskfsDriver.open(disk, {
      volumeId: `diskfs:${workspace}`,
      formatIfEmpty: !spec.readOnly,
      uid: DEFAULT_GUEST_UID,
      gid: DEFAULT_GUEST_GID,
    });
    this.mountedDisks.push({
      driver,
      closeDisk: async () => {
        await disk.close();
        port.close();
      },
    });
    await this.engine.mount({
      at: spec.at,
      driver,
      type: "diskfs",
      readOnly: spec.readOnly ?? false,
      createMountPoint: spec.createMountPoint ?? spec.at !== "/",
    });
  }

  private admitLane(
    reqId: number,
    pid: number,
    caller: CallerContext = { ...ROOT_CALLER, pid },
  ): { readonly response: KernelWorkerResponse; readonly transfer: Transferable[] } {
    const laneCaller: CallerContext = { ...caller, pid };
    const admitted = this.supervisor.admitLane();
    const channel = new MessageChannel();
    this.dispatcher.attachLane(admitted.view, channel.port1, { caller: laneCaller });
    return {
      response: {
        id: reqId,
        ok: true,
        result: {
          laneId: admitted.view.laneId,
          pid,
          sab: admitted.view.sab,
          doorbellPort: channel.port2,
          ownerEpoch: admitted.ownerEpoch,
          caller: laneCaller,
        },
      },
      transfer: [channel.port2],
    };
  }

  private async readWholeFile(path: string, maxBytes = 16 * 1024 * 1024): Promise<Uint8Array> {
    const file = await this.engine.openPath(encodeBytePath(path), { access: "read" }, ROOT_CALLER);
    try {
      const st = await file.stat();
      if (st.kind === "directory") {
        throw new VfsErrnoError(Errno.EISDIR, `Cannot read directory: ${path}`);
      }
      if (Number(st.size) > maxBytes) {
        throw new VfsErrnoError(Errno.ERANGE, `File exceeds maxBytes (${maxBytes})`);
      }
      const out = new Uint8Array(Number(st.size));
      let off = 0;
      while (off < out.byteLength) {
        const n = await file.read(out.subarray(off), { offset: BigInt(off) });
        if (n <= 0) break;
        off += n;
      }
      return off === out.byteLength ? out : out.subarray(0, off);
    } finally {
      await file.close();
    }
  }

  private async writeWholeFile(
    path: string,
    bytes: Uint8Array,
    durable: boolean,
    mode: number,
    exclusive = false,
  ): Promise<void> {
    const file = await this.engine.openPath(
      encodeBytePath(path),
      { access: "write", create: true, exclusive, truncate: !exclusive, mode },
      HOST_CREATE_CALLER,
    );
    try {
      let off = 0;
      while (off < bytes.byteLength) {
        const n = await file.write(bytes.subarray(off), { offset: BigInt(off) });
        if (n <= 0) break;
        off += n;
      }
      if (durable) await file.sync();
    } finally {
      await file.close();
    }
  }

  private async mkdirPath(path: string, recursive: boolean, mode: number): Promise<void> {
    const parts = path.split("/").filter(Boolean);
    if (parts.length === 0) return;
    if (!recursive) {
      const parent = await this.engine.openParentRootForPath(
        encodeBytePath(path),
        HOST_CREATE_CALLER,
      );
      try {
        await parent.parentRoot.mkdir(parent.leaf, { mode });
      } finally {
        await parent.parentRoot.close();
      }
      return;
    }
    let current = "";
    const created: string[] = [];
    try {
      for (const part of parts) {
        current += `/${part}`;
        if (await this.ensureDirStep(current, mode)) created.push(current);
      }
    } catch (err) {
      for (let i = created.length - 1; i >= 0; i--) {
        await this.rmdirPath(created[i]!).catch(() => {});
      }
      throw err;
    }
  }

  private async ensureDirStep(current: string, mode: number): Promise<boolean> {
    if (await this.dirExistsAt(current)) return false;
    const parent = await this.engine.openParentRootForPath(
      encodeBytePath(current),
      HOST_CREATE_CALLER,
    );
    try {
      await parent.parentRoot.mkdir(parent.leaf, { mode });
      return true;
    } catch (err) {
      if (!isVfsErrnoError(err) || err.errno !== Errno.EEXIST) throw err;
      if (!(await this.dirExistsAt(current))) {
        throw new VfsErrnoError(Errno.ENOENT, `Dangling symlink at ${current}`);
      }
      return false;
    } finally {
      await parent.parentRoot.close();
    }
  }

  private async dirExistsAt(path: string): Promise<boolean> {
    try {
      const st = await this.engine.statPath(encodeBytePath(path), { follow: true });
      if (st.kind !== "directory")
        throw new VfsErrnoError(Errno.ENOTDIR, `Not a directory: ${path}`);
      return true;
    } catch (err) {
      if (isVfsErrnoError(err) && err.errno === Errno.ENOENT) return false;
      throw err;
    }
  }

  private async unlinkPath(path: string): Promise<void> {
    const parent = await this.engine.openParentRootForPath(encodeBytePath(path), ROOT_CALLER);
    try {
      if (parent.trailingSlash) {
        throw new VfsErrnoError(Errno.ENOTDIR, "Cannot unlink path with trailing slash");
      }
      await parent.parentRoot.unlink(parent.leaf);
    } finally {
      await parent.parentRoot.close();
    }
  }

  private async unbindSocketPath(path: string, expectedIno?: number): Promise<void> {
    if (expectedIno === undefined) {
      await this.unlinkPath(path);
      return;
    }
    const parent = await this.engine.openParentRootForPath(encodeBytePath(path), ROOT_CALLER);
    try {
      if (parent.trailingSlash) {
        throw new VfsErrnoError(Errno.ENOTDIR, "Cannot unlink path with trailing slash");
      }
      const current = await parent.parentRoot.stat(parent.leaf, { follow: false });
      if (current.kind !== "socket" || Number(current.ino) !== expectedIno) {
        throw new VfsErrnoError(Errno.ENOENT, "Socket binding no longer matches path");
      }
      await parent.parentRoot.unlink(parent.leaf);
    } finally {
      await parent.parentRoot.close();
    }
  }

  private async rmdirPath(path: string): Promise<void> {
    const parent = await this.engine.openParentRootForPath(encodeBytePath(path), ROOT_CALLER);
    try {
      await parent.parentRoot.rmdir(parent.leaf);
    } finally {
      await parent.parentRoot.close();
    }
  }

  private async renamePath(from: string, to: string): Promise<void> {
    const src = await this.engine.openParentRootForPath(encodeBytePath(from), ROOT_CALLER);
    try {
      const dst = await this.engine.openParentRootForPath(encodeBytePath(to), ROOT_CALLER);
      try {
        await validateRenameTrailingSlash(src, dst);
        await dst.parentRoot.renameFrom(src.parentRoot, src.leaf, dst.leaf);
      } finally {
        await dst.parentRoot.close();
      }
    } finally {
      await src.parentRoot.close();
    }
  }

  private async readdirPath(
    path: string,
  ): Promise<readonly { name: string; ino: bigint; kind: string }[]> {
    const root = await this.engine.openRoot(encodeBytePath(path), {}, ROOT_CALLER);
    const dec = new TextDecoder();
    const out: { name: string; ino: bigint; kind: string }[] = [];
    try {
      for await (const page of root.readdir(".", { pageEntries: 256 })) {
        for (const entry of page) {
          out.push({ name: dec.decode(entry.name), ino: entry.ino, kind: entry.kind });
        }
      }
      return out;
    } finally {
      await root.close();
    }
  }

  private async listFilesRecursive(basePath: string): Promise<readonly string[]> {
    const out: string[] = [];
    const queue = [basePath.replace(/\/+$/, "") || "/"];
    for (let i = 0; i < queue.length; i++) {
      const dirPath = queue[i]!;
      const entries = await this.readdirPath(dirPath);
      for (const entry of entries) {
        const child = dirPath === "/" ? `/${entry.name}` : `${dirPath}/${entry.name}`;
        if (entry.kind === "directory") queue.push(child);
        else out.push(child);
      }
    }
    return out;
  }

  private async removePath(
    path: string,
    recursive: boolean,
    ifContent?: Uint8Array,
  ): Promise<void> {
    if (ifContent !== undefined) {
      const st = await this.engine.statPath(encodeBytePath(path), { follow: false });
      if (st.kind !== "file") {
        throw new VfsErrnoError(Errno.EAGAIN, "Conditional remove requires a regular file");
      }
      const current = await this.readWholeFile(path);
      if (current.byteLength !== ifContent.byteLength) {
        throw new VfsErrnoError(Errno.EAGAIN, "Conditional remove content mismatch");
      }
      for (let i = 0; i < current.byteLength; i++) {
        if (current[i] !== ifContent[i]) {
          throw new VfsErrnoError(Errno.EAGAIN, "Conditional remove content mismatch");
        }
      }
    }
    await this.removeEntryRecursive(path, recursive);
  }

  private async removeEntryRecursive(path: string, recursive: boolean): Promise<void> {
    const parent = await this.engine.openParentRootForPath(encodeBytePath(path), ROOT_CALLER);
    let kind: string;
    let trailingSlash = false;
    try {
      trailingSlash = parent.trailingSlash;
      kind = (await parent.parentRoot.stat(parent.leaf, { follow: false })).kind;
    } finally {
      await parent.parentRoot.close();
    }
    if (kind !== "directory") {
      if (trailingSlash) {
        throw new VfsErrnoError(Errno.ENOTDIR, "Trailing slash requires a directory");
      }
      await this.unlinkPath(path);
      return;
    }
    if (recursive) {
      const entries = await this.readdirPath(path);
      const base = path.replace(/\/+$/, "") || "";
      for (const entry of entries) {
        await this.removeEntryRecursive(`${base}/${entry.name}`, true);
      }
    }
    await this.rmdirPath(path);
  }

  /**
   * Walk an absolute path as POSIX does (`..` after a missing or non-directory component fails)
   * and name it canonically: intermediate symlinks resolve, a final symlink does not.
   */
  private async resolvePath(path: string): Promise<HostResolvedPath | undefined> {
    if (!path.startsWith("/"))
      throw new VfsErrnoError(Errno.EINVAL, "Path resolution requires an absolute path");
    let stat: PathStat;
    try {
      stat = await this.engine.statPath(encodeBytePath(path), { follow: false });
    } catch (err) {
      if (isVfsErrnoError(err) && err.errno === Errno.ENOENT) return undefined;
      throw err;
    }
    const canonical = async (raw: string) =>
      new TextDecoder().decode(await realpathAt(this.engine, encodeBytePath(raw)));
    if (stat.kind === "directory") return { path: await canonical(path), kind: "dir" };
    // A non-directory leaf is a real name: no trailing slash, `.` or `..` survived the walk.
    const slash = path.lastIndexOf("/");
    const parent = await canonical(path.slice(0, slash) || "/");
    const resolved = `${parent === "/" ? "" : parent}/${path.slice(slash + 1)}`;
    if (stat.kind === "symlink")
      return { path: resolved, kind: "symlink", target: await this.readlinkPath(resolved) };
    return { path: resolved, kind: stat.kind === "socket" ? "socket" : "file" };
  }

  private async readlinkPath(path: string): Promise<string> {
    const parent = await this.engine.openParentRootForPath(encodeBytePath(path), ROOT_CALLER);
    try {
      const bytes = await parent.parentRoot.readlink(parent.leaf);
      return new TextDecoder().decode(bytes);
    } finally {
      await parent.parentRoot.close();
    }
  }

  private async symlinkPath(target: string, path: string): Promise<void> {
    const parent = await this.engine.openParentRootForPath(encodeBytePath(path), ROOT_CALLER);
    try {
      if (parent.trailingSlash) {
        throw new VfsErrnoError(Errno.ENOTDIR, "Symlink path cannot end with slash");
      }
      await parent.parentRoot.symlink(encodeBytePath(target), parent.leaf);
    } finally {
      await parent.parentRoot.close();
    }
  }

  private async openHostWatch(path: string, recursive: boolean): Promise<number> {
    const raw = encodeBytePath(path);
    const st = await this.engine.statPath(raw, { follow: true });
    let root: Awaited<ReturnType<VfsEngine["openRoot"]>>;
    let watchRecursive = recursive;
    let filterFile: string | undefined;
    if (st.kind === "directory") {
      root = await this.engine.openRoot(raw, {}, ROOT_CALLER);
    } else {
      const parent = await this.engine.openParentRootForPath(raw, ROOT_CALLER);
      root = parent.parentRoot;
      watchRecursive = false;
      filterFile = st.version.file;
    }
    const watchId = this.nextHostWatchId++;
    const ac = new AbortController();
    this.hostWatches.set(watchId, ac);
    void this.pumpHostWatch(watchId, root, watchRecursive, filterFile, ac.signal);
    return watchId;
  }

  private async pumpHostWatch(
    watchId: number,
    root: Awaited<ReturnType<VfsEngine["openRoot"]>>,
    recursive: boolean,
    filterFile: string | undefined,
    signal: AbortSignal,
  ): Promise<void> {
    try {
      for await (const batch of root.watch({ recursive, signal })) {
        if (batch.kind === "gap") {
          this.emitEvent?.({ type: "watch-event", watchId, kind: "overflow", events: [] });
          continue;
        }
        if (batch.kind !== "changes") continue;
        const matched =
          filterFile === undefined
            ? batch.changes
            : batch.changes.filter((ch) => ch.file === filterFile);
        if (matched.length === 0) continue;
        const events = matched.map((ch) => ({
          type: (ch.kind === "create" || ch.kind === "remove" || ch.kind === "rename"
            ? "rename"
            : "change") as "change" | "rename",
          name: ch.path && ch.path.byteLength > 0 ? decodePathBytes(ch.path) : null,
        }));
        this.emitEvent?.({ type: "watch-event", watchId, kind: "events", events });
      }
    } catch {
      // Aborted or unmounted
    } finally {
      this.hostWatches.delete(watchId);
      this.emitEvent?.({ type: "watch-event", watchId, kind: "closed", events: [] });
      await root.close().catch(() => {});
    }
  }

  private closeHostWatch(watchId: number): void {
    const ac = this.hostWatches.get(watchId);
    if (!ac) return;
    this.hostWatches.delete(watchId);
    ac.abort();
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.unsubAutoSync();
    if (this.bgSyncTimer !== undefined) {
      clearTimeout(this.bgSyncTimer);
      this.bgSyncTimer = undefined;
    }
    for (const ac of this.hostWatches.values()) ac.abort();
    this.hostWatches.clear();
    await this.socketScopes.closeAll().catch(() => {});
    await this.dispatcher.close().catch(() => {});
    if (this.mountedDisks.length > 0) {
      await this.engine.syncAll().catch(() => {});
    }
    for (const mounted of this.mountedDisks.splice(0).reverse()) {
      await mounted.closeDisk().catch(() => {});
    }
    for (const worker of this.ioWorkers.splice(0)) {
      worker.terminate();
    }
  }
}

function defaultMounts(): readonly KernelWorkerMountConfig[] {
  return [
    { at: "/", type: "tmpfs", rootMode: 0o755 },
    { at: "/tmp", type: "tmpfs", rootMode: 0o1777, createMountPoint: true },
    {
      at: "/run",
      type: "tmpfs",
      rootMode: 0o755,
      createMountPoint: true,
      allowSharedMapping: true,
    },
    { at: "/proc", type: "procfs", createMountPoint: true },
    { at: "/dev", type: "devfs", createMountPoint: true },
  ];
}

function formatErrorResponse(id: number, err: unknown): KernelWorkerResponse {
  if (err instanceof UnsupportedFormatError) {
    return { id, ok: false, code: err.code, message: err.message };
  }
  if (isVfsErrnoError(err)) {
    return { id, ok: false, errno: err.errno, message: err.message };
  }
  return { id, ok: false, message: err instanceof Error ? err.message : String(err) };
}

/** Attach a `VfsKernelWorkerHost` to a Web Worker global scope or `MessagePort`. */
export function installVfsKernelWorker(scope: WorkerMessageScope): VfsKernelWorkerHost {
  const host = new VfsKernelWorkerHost((event) => {
    scope.postMessage(event);
  });
  scope.onmessage = (event: MessageEvent) => {
    const req = event.data as KernelWorkerRequest;
    void host.handleRequest(req).then(({ response, transfer }) => {
      scope.postMessage(response, transfer ?? []);
    });
  };
  return host;
}
