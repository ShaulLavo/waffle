import {
  FilesystemError,
  type FileHandle,
  type FileStat,
  type FileTime,
  type ResolvedPath,
} from "../core/filesystem.js"
import type { TaskBinding } from "../vfs/kernel/task-binding.js"
import { encodePathBytes, isCanonicalPath } from "../core/path-bytes.js"
import {
  VFS_SLOT_TABLE_BYTES,
  allocateVfsIdentity,
  createIdentityAllocator,
  createProcessVfsIdentity,
  revokeVfsIdentity,
  wakeVfsLaneLost,
  type VfsConnection,
  type VfsIdentity,
} from "../vfs/runtime-bridge.js"
import { VfsGuestClient, type GuestClientOptions } from "../vfs/transport/guest-client.js"
import { LANE_TOTAL_BYTES, WORD_OWNER_EPOCH } from "../vfs/transport/lane-layout.js"
import { VfsWasiFileSystem, type VfsWasiFileSystemOptions } from "../vfs/wasi/adapter.js"
import type { ExecSelection, ExecSnapshot } from "../vfs/kernel/exec-successor.js"
import type { ReservedSuccessor } from "../browser/process-broker/contracts.js"

const utf8Encoder = new TextEncoder()
const DEFAULT_UID = 1000

// Guest fixtures replace the global constructor while the shared filesystem starts lazily.
const NativeWorker = globalThis.Worker
let sharedWorker: Worker | undefined
let nextInstanceId = 1

function getSharedWorker(): Worker {
  if (sharedWorker) return sharedWorker
  const worker = new NativeWorker(new URL("./vfs-test-fs-worker.ts", import.meta.url).href, {
    type: "module",
  })
  if (typeof (worker as unknown as { unref?: () => void }).unref === "function") {
    ;(worker as unknown as { unref: () => void }).unref()
  }
  sharedWorker = worker
  return worker
}

/**
 * Hold the shared test filesystem Worker for `ms`: a lane attach posted after this call reaches the
 * kernel only once the hold ends.
 */
export function stallTestVfsWorker(ms: number): void {
  getSharedWorker().postMessage({ type: "stall", ms })
}

/**
 * Start the shared test filesystem Worker and resolve once it runs. Browsers start a nested Worker
 * on its parent's event loop, so a parent Worker awaits this before its first synchronous call.
 */
export function startTestVfsWorker(): Promise<void> {
  const channel = new MessageChannel()
  const ready = new Promise<void>((resolve) => {
    channel.port1.onmessage = () => {
      channel.port1.close()
      resolve()
    }
  })
  getSharedWorker().postMessage({ type: "ping", port: channel.port2 }, [channel.port2])
  return ready
}

const cleanupRegistry = new FinalizationRegistry<number>((instanceId) => {
  sharedWorker?.postMessage({ type: "dispose-instance", instanceId })
})

export interface TestVfsNode {
  readonly kind: "dir" | "file" | "symlink" | "socket" | "fifo"
  readonly ino: number
  readonly handle: FileHandle
  mode: number
  readonly size: number
  readonly nlink: number
  readonly atime: FileTime
  readonly mtime: FileTime
  readonly ctime: FileTime
  readonly target: string | undefined
}

function createTestVfsNode(fs: TestVfs, retained: FileHandle, st: FileStat): TestVfsNode {
  const kind = toNodeKind(st.kind)
  return {
    kind,
    ino: st.ino,
    handle: retained,
    get mode(): number {
      return fs.stat(retained).mode ?? 0o644
    },
    set mode(value: number) {
      const err = fs.setMode(retained, value)
      if (err !== 0) throw new FilesystemError(err)
    },
    get size(): number {
      return fs.stat(retained).size
    },
    get nlink(): number {
      return fs.stat(retained).nlink
    },
    get atime(): FileTime {
      return fs.stat(retained).atime
    },
    get mtime(): FileTime {
      return fs.stat(retained).mtime
    },
    get ctime(): FileTime {
      return fs.stat(retained).ctime
    },
    get target(): string | undefined {
      return kind === "symlink" ? fs.readlink(retained) : undefined
    },
  }
}

function toNodeKind(kind: FileStat["kind"]): TestVfsNode["kind"] {
  return kind === "directory" ? "dir" : kind
}

/**
 * Host paths (`lookup`, `mkdirp`, `remove`, `resolveAbsolute`) name the root namespace, so they
 * resolve rooted: absolute symlinks restart at `/`, as a host path on Linux does.
 *
 * Synchronous real-VFS test fixture backed by an isolated `VfsEngine` + `VfsKernelDispatcher`
 * running in a shared background test Worker. Replaces legacy `MemFS` in WASI/process/runtime tests
 * so every test exercises the real production `packages/waffle/vfs/` stack.
 */
export class TestVfs extends VfsWasiFileSystem {
  private readonly instanceId: number
  private readonly nodeCache = new Map<number, TestVfsNode>()
  private disposed = false

  constructor(
    options: VfsWasiFileSystemOptions & {
      readonly backend?: "tmpfs" | "diskfs"
      readonly ttyTable?: SharedArrayBuffer
      /** Also mount the root read-only at this path, a second view of the same files. */
      readonly readOnlyBindAt?: string
      /** The caller's uid and gid; 1000, the root directory's owner, by default. */
      readonly uid?: number
      /** The lane's client class; `VfsGuestClient` by default. */
      readonly guestClient?: new (options: GuestClientOptions) => VfsGuestClient
    } = {},
  ) {
    const instanceId = nextInstanceId++
    const uid = options.uid ?? DEFAULT_UID
    const laneId = instanceId
    const context = instanceId
    const sab = new SharedArrayBuffer(LANE_TOTAL_BYTES)
    const slotTable = new SharedArrayBuffer(VFS_SLOT_TABLE_BYTES)
    Atomics.store(new Int32Array(sab), WORD_OWNER_EPOCH, 1)
    const channel = new MessageChannel()
    const worker = getSharedWorker()
    worker.postMessage(
      {
        type: "create-instance",
        instanceId,
        backend: options.backend,
        laneId,
        context,
        sab,
        slotTable,
        ...(options.ttyTable ? { ttyTable: options.ttyTable } : {}),
        ...(options.readOnlyBindAt ? { readOnlyBindAt: options.readOnlyBindAt } : {}),
        ...(options.uid === undefined ? {} : { uid: options.uid }),
        port: channel.port1,
      },
      [channel.port1],
    )
    const client = new (options.guestClient ?? VfsGuestClient)({
      laneId,
      sab,
      slotTable,
      doorbellPort: channel.port2,
      ownerEpoch: 1,
      caller: { uid, gid: uid, groups: [], contextKey: context, umask: 0 },
    })
    super(client, options)
    this.instanceId = instanceId
    cleanupRegistry.register(this, instanceId, this)
  }

  override preopen(path: string, fd?: number): FileHandle {
    const norm = path.startsWith("/") ? path : `/${path}`
    const clean = norm.replace(/\/+$/, "") || "/"
    if (clean !== "/" && this.lookupHandle(clean, true) === undefined) {
      this.mkdirp(clean)
    }
    return super.preopen(clean, fd)
  }

  mkdirp(path: string, mode = 0o755): void {
    if (!isCanonicalPath(path)) throw new FilesystemError(28, "Noncanonical pathname")
    const clean = path.replace(/^\/+/, "").replace(/\/+$/, "")
    if (!clean) return
    const parts = clean.split("/")
    let cur = ""
    for (const part of parts) {
      if (!part) continue
      cur += `/${part}`
      const existing = this.lookupHandle(cur, true)
      if (existing !== undefined) continue
      const root = this.preopen("/")
      const res = this.resolve(root, cur.slice(1), false, true)
      if (typeof res === "number") throw new FilesystemError(res)
      const created = this.create(res, "directory", false, undefined, mode)
      if (typeof created === "object" && created.error !== 20)
        throw new FilesystemError(created.error)
    }
  }

  override writeFile(path: string, data: Uint8Array | string, mode?: number): void {
    if (!isCanonicalPath(path)) throw new FilesystemError(28, "Noncanonical pathname")
    const norm = path.startsWith("/") ? path : `/${path}`
    const slash = norm.lastIndexOf("/")
    if (slash > 0 && slash < norm.length - 1) this.mkdirp(norm.slice(0, slash))
    const bytes = typeof data === "string" ? utf8Encoder.encode(data) : data
    super.writeFile(norm, bytes)
    if (mode !== undefined) {
      const handle = this.lookupHandle(norm, true)
      if (handle !== undefined) this.setMode(handle, mode)
    }
  }

  readFile(path: string): Uint8Array | undefined {
    const norm = path.startsWith("/") ? path : `/${path}`
    try {
      return this.client.readFileSync(encodePathBytes(norm)).bytes
    } catch {
      return undefined
    }
  }

  lookupHandle(path: string, follow = true): FileHandle | undefined {
    const norm = path.startsWith("/") ? path : `/${path}`
    const root = this.preopen("/")
    if (norm === "/") return root
    const res = this.resolve(root, norm.slice(1), follow, true)
    if (typeof res === "number") {
      if (res === 44) return undefined
      throw new FilesystemError(res)
    }
    return res.node
  }

  lookup(path: string, follow = true): TestVfsNode | undefined {
    const handle = this.lookupHandle(path, follow)
    if (handle === undefined) return undefined
    const st = this.stat(handle)
    const cached = this.nodeCache.get(st.ino)
    if (cached) return cached
    if (st.kind !== "symlink" && st.kind !== "socket") {
      this.retain(handle)
    }
    const node = createTestVfsNode(this, handle, st)
    this.nodeCache.set(st.ino, node)
    return node
  }

  handleForNode(node: TestVfsNode): FileHandle {
    return node.handle
  }

  remove(path: string): boolean {
    const norm = path.startsWith("/") ? path : `/${path}`
    if (norm === "/") return false
    const root = this.preopen("/")
    const res = this.resolve(root, norm.slice(1), false, true)
    if (typeof res === "number" || res.node === undefined) return false
    const st = this.stat(res.node)
    const err = this.removePath(res, st.kind === "directory")
    if (err === 0) this.nodeCache.delete(st.ino)
    return err === 0
  }

  resolveAbsolute(path: string, follow = true): ResolvedPath {
    const norm = path.startsWith("/") ? path : `/${path}`
    const root = this.preopen("/")
    const rel = norm === "/" ? "." : norm.slice(1)
    const res = this.resolve(root, rel, follow, true)
    if (typeof res === "number") throw new FilesystemError(res)
    return res
  }

  override close(): void {
    if (this.disposed) return
    this.disposed = true
    cleanupRegistry.unregister(this)
    this.nodeCache.clear()
    try {
      super.close()
    } finally {
      sharedWorker?.postMessage({ type: "dispose-instance", instanceId: this.instanceId })
    }
  }
}

export function decode(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes.slice())
}

const startedInstances = new Map<number, number>()

export function createTestVfsIdentity(parent?: VfsIdentity): VfsIdentity {
  if (parent) return createProcessVfsIdentity(parent)
  const allocator = createIdentityAllocator()
  // Word 0 holds the revocation state; word 1 carries the test instanceId across Worker hops.
  const rootRevocation = new SharedArrayBuffer(8)
  const instanceId = nextInstanceId++
  Atomics.store(new Int32Array(rootRevocation), 1, instanceId)
  return allocateVfsIdentity({ allocator, ownerEpoch: 1, rootRevocation })
}

export function connectTestVfsIdentity(
  identity: VfsIdentity,
  backend: "tmpfs" | "diskfs" = "tmpfs",
  cwd?: string,
  park?: SharedArrayBuffer,
): { readonly client: VfsConnection; dispose(): void } {
  const rootRev = identity.revocations[0]!
  let instanceId = rootRev.byteLength >= 8 ? Atomics.load(new Int32Array(rootRev), 1) : 0
  if (instanceId <= 0) {
    instanceId = nextInstanceId++
  }
  const refs = startedInstances.get(instanceId) ?? 0
  startedInstances.set(instanceId, refs + 1)
  const channel = new MessageChannel()
  const worker = getSharedWorker()
  if (refs === 0) {
    worker.postMessage(
      {
        type: "create-instance",
        instanceId,
        backend,
        laneId: identity.laneId,
        context: identity.contextKey,
        sab: identity.sab,
        slotTable: identity.slotTable,
        ...(park ? { park } : {}),
        port: channel.port1,
      },
      [channel.port1],
    )
  } else {
    worker.postMessage(
      {
        type: "attach-lane",
        instanceId,
        laneId: identity.laneId,
        context: identity.contextKey,
        sab: identity.sab,
        slotTable: identity.slotTable,
        ...(cwd !== undefined ? { cwd } : {}),
        ...(park ? { park } : {}),
        port: channel.port1,
      },
      [channel.port1],
    )
  }
  const client: VfsConnection = { ...identity, port: channel.port2 }
  let disposed = false
  return {
    client,
    dispose() {
      if (disposed) return
      disposed = true
      revokeVfsIdentity(identity)
      channel.port2.close()
      const remaining = (startedInstances.get(instanceId) ?? 1) - 1
      if (remaining > 0) {
        startedInstances.set(instanceId, remaining)
        return
      }
      startedInstances.delete(instanceId)
      sharedWorker?.postMessage({ type: "dispose-instance", instanceId })
    },
  }
}

export function createTestVfsConnection(
  parent?: VfsIdentity,
  backend: "tmpfs" | "diskfs" = "tmpfs",
  park?: SharedArrayBuffer,
): { readonly client: VfsConnection; dispose(): void } {
  return connectTestVfsIdentity(createTestVfsIdentity(parent), backend, undefined, park)
}

export function connectTestVfsPair(identity: VfsIdentity): {
  readonly client: VfsConnection
  readonly server: VfsConnection
} {
  const channel = new MessageChannel()
  return {
    client: { ...identity, port: channel.port2 },
    server: { ...identity, port: channel.port1 },
  }
}

export function createTestVfsPair(parent?: VfsIdentity): {
  readonly client: VfsConnection
  readonly server: VfsConnection
} {
  return connectTestVfsPair(createTestVfsIdentity(parent))
}

/** Ask the shared test filesystem Worker one question over a fresh port. */
function ask<T>(message: Record<string, unknown>, transfer: Transferable[]): Promise<T> {
  const reply = new MessageChannel()
  const answered = new Promise<T>((resolve) => {
    reply.port1.onmessage = (event) => {
      reply.port1.close()
      resolve(event.data as T)
    }
  })
  getSharedWorker().postMessage({ ...message, reply: reply.port2 }, transfer.concat(reply.port2))
  return answered
}

/** Match the page's lane-only revoke and post-stop context retirement. */
export function settleTestExecLane(
  identity: VfsIdentity,
  type: "revoke-exec-lane" | "retire-predecessor",
  successor?: number,
): Promise<void> {
  wakeVfsLaneLost(identity)
  const instanceId = Atomics.load(new Int32Array(identity.revocations[0]!), 1)
  return ask(
    { type, instanceId, context: identity.contextKey, laneId: identity.laneId, successor },
    [],
  )
}

/**
 * Exec staging against the test filesystem Worker, as `SharedFilesystem.reserveSuccessor` does
 * against the kernel worker: the successor's lane is attached before its image connects, and the
 * returned connection is the one that image's `connect` must hand out. With `task` the record is
 * a spawned child running for that task instead, with locks of its own.
 */
export async function stageTestVfsSuccessor(
  source: VfsIdentity,
  keptFds: readonly number[],
  cwd?: string,
  park?: SharedArrayBuffer,
  task?: TaskBinding,
) {
  const result = await reserveTestVfsSuccessor(source, { fds: keptFds }, cwd, park, task)
  if (!task) await result.staged.populate()
  return result
}

export async function reserveTestVfsSuccessor(
  source: VfsIdentity,
  selection: ExecSelection,
  cwd?: string,
  park?: SharedArrayBuffer,
  task?: TaskBinding,
): Promise<{
  readonly staged: ReservedSuccessor
  readonly connection: { readonly client: VfsConnection; dispose(): void }
}> {
  const instanceId = Atomics.load(new Int32Array(source.revocations[0]!), 1)
  const identity = createProcessVfsIdentity(source)
  const channel = new MessageChannel()
  const answer = await ask<{ kernelFds?: number[]; stagedCwd?: string | null; error?: string }>(
    {
      type: "stage-successor",
      instanceId,
      sourceContext: source.contextKey,
      selection,
      ...(task ? { task } : {}),
      laneId: identity.laneId,
      context: identity.contextKey,
      sab: identity.sab,
      slotTable: identity.slotTable,
      ...(cwd !== undefined ? { cwd } : {}),
      ...(park ? { park } : {}),
      port: channel.port1,
    },
    [channel.port1],
  )
  if (answer.error !== undefined) {
    channel.port2.close()
    throw new FilesystemError(29, answer.error)
  }
  startedInstances.set(instanceId, (startedInstances.get(instanceId) ?? 0) + 1)
  let disposed = false
  const dispose = () => {
    if (disposed) return
    disposed = true
    revokeVfsIdentity(identity)
    channel.port2.close()
    const remaining = (startedInstances.get(instanceId) ?? 1) - 1
    if (remaining > 0) {
      startedInstances.set(instanceId, remaining)
      return
    }
    startedInstances.delete(instanceId)
    sharedWorker?.postMessage({ type: "dispose-instance", instanceId })
  }
  const staged: ReservedSuccessor = {
    populate: () =>
      ask<ExecSnapshot | undefined>(
        { type: "populate-exec", instanceId, context: identity.contextKey },
        [],
      ),
    identity,
    kernelFds: answer.kernelFds ?? [],
    ...(answer.stagedCwd !== undefined ? { stagedCwd: answer.stagedCwd } : {}),
    publish: () =>
      getSharedWorker().postMessage({
        type: "publish-process",
        instanceId,
        context: identity.contextKey,
      }),
    rollback: async () => {
      revokeVfsIdentity(identity)
      await ask({ type: "exit-process", instanceId, context: identity.contextKey }, [])
      dispose()
    },
  }
  return { staged, connection: { client: { ...identity, port: channel.port2 }, dispose } }
}
