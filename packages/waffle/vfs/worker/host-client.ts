import { VfsErrnoError, type ErrnoCode } from "../errno.js";
import type { CallerContext, PathStat } from "../types.js";
import {
  UnsupportedFormatError,
  type AdmittedGuestLane,
  type HostResolvedPath,
  type HostWatchNotification,
  type KernelWorkerInitConfig,
  type KernelWorkerRequest,
  type KernelWorkerResponse,
  type SerializedDirectoryEntry,
} from "./protocol.js";

interface PendingRequest {
  readonly resolve: (value: unknown) => void;
  readonly reject: (err: Error) => void;
}

/**
 * Page-side async client for `VfsKernelWorker` (never blocks UI thread, owns no FS tree).
 */
export class VfsWorkerHostClient {
  private readonly worker: Worker;
  private readonly ownsWorker: boolean;
  private readonly pending = new Map<number, PendingRequest>();
  private readonly watchListeners = new Map<number, (event: HostWatchNotification) => void>();
  private nextId = 1;
  private disposed = false;

  private constructor(worker: Worker, ownsWorker: boolean) {
    this.worker = worker;
    this.ownsWorker = ownsWorker;
    this.worker.onmessage = (event: MessageEvent) => {
      const data = event.data as KernelWorkerResponse | HostWatchNotification;
      if (
        typeof data === "object" &&
        data !== null &&
        "type" in data &&
        data.type === "watch-event"
      ) {
        this.watchListeners.get(data.watchId)?.(data);
        if (data.kind === "closed") this.watchListeners.delete(data.watchId);
        return;
      }
      const msg = data as KernelWorkerResponse;
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id);
      if (msg.ok) {
        entry.resolve(msg.result);
        return;
      }
      entry.reject(decodeWorkerError(msg));
    };
    this.worker.onerror = (event: ErrorEvent) => {
      const err = new Error(event.message || "VFS Kernel Worker crashed");
      for (const entry of this.pending.values()) entry.reject(err);
      this.pending.clear();
    };
  }

  static create(
    config: KernelWorkerInitConfig,
    options: { readonly worker?: Worker; readonly workerUrl?: string } = {},
  ): { readonly client: VfsWorkerHostClient; readonly ready: Promise<void> } {
    const ownsWorker = !options.worker;
    const worker =
      options.worker ??
      new Worker(options.workerUrl ?? new URL("./kernel-worker.ts", import.meta.url), {
        type: "module",
        name: "waffle-vfs-kernel",
      });
    const client = new VfsWorkerHostClient(worker, ownsWorker);
    const transfer: Transferable[] = [];
    for (const m of config.mounts) {
      if (m.opfsPort) transfer.push(m.opfsPort);
    }
    const ready = (client.call({ type: "init", config }, transfer) as Promise<void>).catch(
      (err: unknown) => {
        if (ownsWorker) worker.terminate();
        throw err;
      },
    );
    return { client, ready };
  }

  static async open(
    config: KernelWorkerInitConfig,
    options: { readonly worker?: Worker; readonly workerUrl?: string } = {},
  ): Promise<VfsWorkerHostClient> {
    const { client, ready } = VfsWorkerHostClient.create(config, options);
    await ready;
    return client;
  }

  admitGuestLane(pid: number, caller?: CallerContext): Promise<AdmittedGuestLane> {
    return this.call({
      type: "admitLane",
      pid,
      ...(caller ? { caller } : {}),
    }) as Promise<AdmittedGuestLane>;
  }

  attachGuestLane(
    laneId: number,
    pid: number,
    sab: SharedArrayBuffer,
    doorbellPort: MessagePort,
    caller?: CallerContext,
  ): Promise<void> {
    return this.call(
      {
        type: "attachLane",
        laneId,
        pid,
        sab,
        doorbellPort,
        ...(caller ? { caller } : {}),
      },
      [doorbellPort],
    ) as Promise<void>;
  }

  detachGuestLane(laneId: number): Promise<void> {
    return this.call({ type: "detachLane", laneId }) as Promise<void>;
  }

  exitProcess(pid: number): Promise<void> {
    return this.call({ type: "exitProcess", pid }) as Promise<void>;
  }

  stat(path: string, follow = true): Promise<PathStat> {
    return this.call({ type: "stat", path, follow }) as Promise<PathStat>;
  }

  readFile(path: string, maxBytes?: number): Promise<Uint8Array> {
    return this.call({
      type: "readFile",
      path,
      ...(maxBytes !== undefined ? { maxBytes } : {}),
    }) as Promise<Uint8Array>;
  }

  writeFile(
    path: string,
    bytes: Uint8Array,
    options: {
      readonly durable?: boolean;
      readonly exclusive?: boolean;
      readonly mode?: number;
    } = {},
  ): Promise<void> {
    return this.call({
      type: "writeFile",
      path,
      bytes,
      ...definedOptions(options),
    }) as Promise<void>;
  }

  mkdir(
    path: string,
    options: { readonly recursive?: boolean; readonly mode?: number } = {},
  ): Promise<void> {
    return this.call({
      type: "mkdir",
      path,
      ...definedOptions(options),
    }) as Promise<void>;
  }

  unlink(path: string): Promise<void> {
    return this.call({ type: "unlink", path }) as Promise<void>;
  }

  rmdir(path: string): Promise<void> {
    return this.call({ type: "rmdir", path }) as Promise<void>;
  }

  remove(
    path: string,
    options: { readonly recursive?: boolean; readonly ifContent?: Uint8Array } = {},
  ): Promise<void> {
    return this.call({
      type: "remove",
      path,
      ...definedOptions(options),
    }) as Promise<void>;
  }

  rename(from: string, to: string): Promise<void> {
    return this.call({ type: "rename", from, to }) as Promise<void>;
  }

  readdir(path: string): Promise<readonly SerializedDirectoryEntry[]> {
    return this.call({ type: "readdir", path }) as Promise<readonly SerializedDirectoryEntry[]>;
  }

  listFiles(path: string): Promise<readonly string[]> {
    return this.call({ type: "listFiles", path }) as Promise<readonly string[]>;
  }

  readlink(path: string): Promise<string> {
    return this.call({ type: "readlink", path }) as Promise<string>;
  }

  resolvePath(path: string): Promise<HostResolvedPath | undefined> {
    return this.call({ type: "resolvePath", path }) as Promise<HostResolvedPath | undefined>;
  }

  symlink(target: string, path: string): Promise<void> {
    return this.call({ type: "symlink", target, path }) as Promise<void>;
  }

  async watch(
    path: string,
    recursive: boolean,
    listener: (event: HostWatchNotification) => void,
  ): Promise<{ readonly watchId: number; close(): Promise<void> }> {
    const watchId = (await this.call({ type: "watchOpen", path, recursive })) as number;
    this.watchListeners.set(watchId, listener);
    return {
      watchId,
      close: async () => {
        this.watchListeners.delete(watchId);
        await this.call({ type: "watchClose", watchId });
      },
    };
  }

  discardFd(transferId: bigint): Promise<void> {
    return this.call({ type: "discardFd", transferId }) as Promise<void>;
  }

  readExportedFd(transferId: bigint, offset: bigint, length: number): Promise<Uint8Array> {
    return this.call({ type: "readExportedFd", transferId, offset, length }) as Promise<Uint8Array>;
  }

  writeExportedFd(
    transferId: bigint,
    offset: bigint,
    bytes: Uint8Array,
    append: boolean,
  ): Promise<{ readonly written: number; readonly offset: bigint }> {
    return this.call({
      type: "writeExportedFd",
      transferId,
      offset,
      bytes,
      append,
    }) as Promise<{ readonly written: number; readonly offset: bigint }>;
  }

  bindSocketPath(path: string): Promise<number> {
    return this.call({ type: "bindSocketPath", path }) as Promise<number>;
  }

  connectSocketPath(path: string): Promise<number> {
    return this.call({ type: "connectSocketPath", path }) as Promise<number>;
  }

  unbindSocketPath(path: string, expectedIno?: number): Promise<void> {
    return this.call({
      type: "unbindSocketPath",
      path,
      ...(expectedIno !== undefined ? { expectedIno } : {}),
    }) as Promise<void>;
  }

  openDirHandle(path: string): Promise<{ readonly handle: number; readonly ino: number }> {
    return this.call({ type: "openDirHandle", path }) as Promise<{
      readonly handle: number;
      readonly ino: number;
    }>;
  }

  closeDirHandle(handle: number): Promise<void> {
    return this.call({ type: "closeDirHandle", handle }) as Promise<void>;
  }

  openSocketScope(
    pid: number,
    dirHandle: number,
    caller: CallerContext,
  ): Promise<{ readonly scopeId: number; readonly rootIno: number }> {
    return this.call({ type: "openSocketScope", pid, dirHandle, caller }) as Promise<{
      readonly scopeId: number;
      readonly rootIno: number;
    }>;
  }

  scopeBindSocket(scopeId: number, path: string): Promise<unknown> {
    return this.call({ type: "scopeBindSocket", scopeId, path });
  }

  scopeConnectSocket(scopeId: number, path: string): Promise<unknown> {
    return this.call({ type: "scopeConnectSocket", scopeId, path });
  }

  scopeUnbindSocket(scopeId: number, bindingId: number, unlink: boolean): Promise<number> {
    return this.call({ type: "scopeUnbindSocket", scopeId, bindingId, unlink }) as Promise<number>;
  }

  closeSocketScope(scopeId: number): Promise<void> {
    return this.call({ type: "closeSocketScope", scopeId }) as Promise<void>;
  }

  sync(): Promise<void> {
    return this.call({ type: "sync" }) as Promise<void>;
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    try {
      await this.call({ type: "dispose" });
    } finally {
      if (this.ownsWorker) this.worker.terminate();
    }
  }

  private call(
    body: DistributiveOmit<KernelWorkerRequest, "id">,
    transfer: Transferable[] = [],
  ): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.worker.postMessage({ ...body, id }, transfer);
    });
  }
}

type DistributiveOmit<T, K extends keyof T> = T extends unknown ? Omit<T, K> : never;

function decodeWorkerError(msg: Extract<KernelWorkerResponse, { readonly ok: false }>): Error {
  if (msg.code === "UNSUPPORTED_FORMAT") return new UnsupportedFormatError(msg.message);
  if (msg.errno !== undefined) return new VfsErrnoError(msg.errno as ErrnoCode, msg.message);
  return new Error(msg.message);
}

/** Copy only the options a caller set, so absent keys never cross the Worker boundary. */
function definedOptions<T extends object>(options: T): Partial<T> {
  const out: Partial<T> = {};
  for (const key of Object.keys(options) as (keyof T)[]) {
    if (options[key] !== undefined) out[key] = options[key];
  }
  return out;
}
