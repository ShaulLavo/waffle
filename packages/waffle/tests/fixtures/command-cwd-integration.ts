import { BrowserProcessBroker } from "../../browser/process-broker.js"
import { createRuntimeTerminalCodec } from "../../browser/runtime-terminals.js"
import { DescriptorTable } from "../../core/descriptors.js"
import { ENOENT } from "../../core/control/errno.js"
import type { ResolvedPath } from "../../core/filesystem.js"
import {
  connectTestVfsIdentity,
  createTestVfsIdentity,
  reserveTestVfsSuccessor,
  settleTestExecLane,
} from "../vfs-test-fs.js"
import { revokeVfsIdentity, VfsRuntimeClient } from "../../vfs/runtime-bridge.js"
import { rewriteInterrupts } from "../../interrupt/rewriter.js"
import { declareModuleMemory } from "../../memory/declarations.js"
import { SharedMemoryLedger, declareSharedMemoryPlatform } from "../../memory/reservations.js"
import { ProcessIdentityAllocator } from "../../proc/identity.js"
import { ExecutableRegistry } from "../../proc/registry.js"
import { ProcessTable } from "../../proc/table.js"
import type { ExecRequest, ProcessExit } from "../../proc/types.js"
import {
  WorkerProcessClient,
  createWorkerProcessTransport,
  type WorkerProcessMessage,
} from "../../proc/worker-client.js"
import { createWorkerPipeCodec } from "../../proc/worker-pipes.js"
import { execCallerGuest } from "./exec-guest.js"
import { installExecNodeWorkers } from "./exec-node-host.js"
import { onAbandonedTest, realGlobalWorker } from "../helpers/global-worker.js"
import { attachOwner, ownerWorker, spawnableFilesystem } from "../owner-page-helpers.js"
import { publishHostSpawn } from "../../proc/owner/host-spawn.js"

const encoder = new TextEncoder()
const decoder = new TextDecoder()

async function bounded<T>(promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("command-cwd integration deadline")), 15_000)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

type CommandCwdMode = "spawn" | "exec" | "exec-stdout-only"

interface CommandCwdRunOptions {
  readonly mode: CommandCwdMode
  readonly guestBytes: Uint8Array
  readonly cwd: string
  readonly env: Readonly<Record<string, string>>
  readonly files: Readonly<Record<string, string>>
  readonly args?: readonly string[]
  /** Duplicate stdout into a specified child slot before the launcher places preopens. */
  readonly inheritOutputAt?: number
  /** Spawn only: rename a directory from outside after admission, before the guest starts. */
  readonly renameBeforeStart?: Readonly<{ from: string; to: string }>
  /** Absolute paths whose contents (or `null` when absent) are read after the exit. */
  readonly readBack?: readonly string[]
}

interface CommandCwdRunResult {
  readonly result: ProcessExit
  readonly output: string
  readonly errors: readonly unknown[]
  readonly files: Readonly<Record<string, string | null>>
}

function compileAdmittedGuest(bytes: Uint8Array): WebAssembly.Module {
  const rewritten = rewriteInterrupts(bytes)
  const module = new WebAssembly.Module(rewritten)
  declareModuleMemory(module, rewritten)
  return module
}

function createStdioDescriptors(): DescriptorTable {
  const descriptors = new DescriptorTable()
  const rights = (1n << 29n) - 1n
  for (const fd of [1, 2]) {
    descriptors.openAt(
      fd,
      {
        kind: "terminal",
        read: () => 0,
        write: () => 0,
        readiness: () => ({ readable: true, writable: true, hangup: false }),
      },
      rights,
      0n,
    )
  }
  return descriptors
}

function registerCommandPrograms(
  registry: ExecutableRegistry,
  options: CommandCwdRunOptions,
): { readonly targetArgs: string[]; readonly targetEnv: Record<string, string> } {
  const targetModule = compileAdmittedGuest(options.guestBytes)
  const targetArgs = ["command-cwd"].concat(options.args ?? [])
  const targetEnv: Record<string, string> = { ...options.env }
  registry.register("target", { adapter: "preview1", module: targetModule })
  if (options.mode === "spawn") return { targetArgs, targetEnv }

  const fds =
    options.mode === "exec-stdout-only"
      ? [{ parent: 1, child: 1 }]
      : [
          { parent: 1, child: 1 },
          { parent: 3, child: 3 },
        ]
  const execRequest: ExecRequest = {
    executable: "target",
    argv: targetArgs,
    env: targetEnv,
    cwd: options.cwd,
    fds,
  }
  registry.register("caller", {
    adapter: "preview1",
    module: () => execCallerGuest(execRequest),
  })
  return { targetArgs, targetEnv }
}

function ensureSeedParents(client: VfsRuntimeClient, root: number, path: string): void {
  const parts = path.split("/").filter(Boolean)
  let prefix = ""
  for (let i = 0; i < parts.length - 1; i++) {
    prefix = prefix ? `${prefix}/${parts[i]}` : parts[i]!
    const resolved = client.resolve(root, prefix, false)
    if (typeof resolved === "number") {
      throw new Error(`seed resolve ${prefix} failed (${resolved})`)
    }
    if (resolved.node !== undefined) continue
    const created = client.create(resolved, "directory", false)
    if (typeof created === "number") {
      client.release(created)
      continue
    }
    if (created.error !== 20) {
      throw new Error(`seed mkdir ${prefix} failed (${created.error})`)
    }
  }
}

function resolveSeedPath(client: VfsRuntimeClient, root: number, path: string) {
  const resolved = client.resolve(root, path.replace(/^\/+/, ""), false)
  if (typeof resolved === "number") throw new Error(`resolve ${path} failed (${resolved})`)
  return resolved
}

function releaseResolved(client: VfsRuntimeClient, resolved: ResolvedPath): void {
  if (resolved.node !== undefined) client.release(resolved.node)
  if (resolved.parent !== undefined) client.release(resolved.parent)
}

function renameFromOutside(
  client: VfsRuntimeClient,
  rename: Readonly<{ from: string; to: string }>,
): void {
  const root = client.preopen("/")
  try {
    const from = resolveSeedPath(client, root, rename.from)
    const to = resolveSeedPath(client, root, rename.to)
    const error = client.rename(from, to)
    releaseResolved(client, from)
    releaseResolved(client, to)
    if (error !== 0) throw new Error(`rename ${rename.from} -> ${rename.to} failed (${error})`)
  } finally {
    client.release(root)
  }
}

function readBackFiles(
  client: VfsRuntimeClient,
  paths: readonly string[],
): Record<string, string | null> {
  const root = client.preopen("/")
  try {
    return Object.fromEntries(
      paths.map((path) => {
        const resolved = client.resolve(root, path.replace(/^\/+/, ""), false)
        if (resolved === ENOENT) return [path, null]
        if (typeof resolved === "number") throw new Error(`resolve ${path} failed (${resolved})`)
        const buffer = new Uint8Array(4096)
        if (resolved.node !== undefined) client.retain(resolved.node, { access: "read" })
        const count = resolved.node === undefined ? null : client.read(resolved.node, [buffer], 0)
        releaseResolved(client, resolved)
        if (count === null) return [path, null]
        if (count < 0) throw new Error(`read ${path} failed (${count})`)
        return [path, decoder.decode(buffer.subarray(0, count))]
      }),
    )
  } finally {
    client.release(root)
  }
}

function seedIntegrationFiles(
  client: VfsRuntimeClient,
  files: Readonly<Record<string, string>>,
): void {
  const root = client.preopen("/")
  try {
    for (const [path, contents] of Object.entries(files)) {
      ensureSeedParents(client, root, path)
      client.writeFile(path, encoder.encode(contents))
    }
  } finally {
    client.release(root)
  }
}

/**
 * Run a final-linked C or Rust command guest through real Waffle
 * `BrowserProcessBroker`, `FilesystemService`, and real `preview1Executor`
 * Workers via either `spawn` or `exec` (with or without `/` preopen).
 */
export async function runCommandCwdIntegration(
  options: CommandCwdRunOptions,
): Promise<CommandCwdRunResult> {
  // The process owner runs as a Web Worker; guests run on the installed Node workers.
  const owners: Worker[] = []
  const owner = () => {
    const worker = ownerWorker(realGlobalWorker)()
    owners.push(worker)
    return worker
  }
  const restoreWorkers = installExecNodeWorkers()
  const disarmOwners = onAbandonedTest(() => {
    for (const worker of owners) worker.terminate()
  })
  const platform = declareSharedMemoryPlatform({ kind: "unbounded" })
  const reservations = new SharedMemoryLedger(platform).openRuntime(platform)
  const identities = new ProcessIdentityAllocator()
  const table = new ProcessTable(identities)
  const registry = new ExecutableRegistry()
  const rootFs = createTestVfsIdentity()
  const disposals: (() => void)[] = []
  // Successor lanes attached at exec staging, handed to the successor image's `connect`.
  const staged = new Map<number, ReturnType<typeof connectTestVfsIdentity>>()
  const parks = new Map<number, { readonly sab: SharedArrayBuffer; release(): void }>()
  const releasePark = (laneId: number) => {
    const hold = parks.get(laneId)
    if (!hold) return
    parks.delete(laneId)
    hold.release()
  }
  const spawnedCwds = new Map<number, string>()
  const rootConn = connectTestVfsIdentity(rootFs)
  disposals.push(() => rootConn.dispose())
  const seedClient = new VfsRuntimeClient(rootConn.client)
  seedIntegrationFiles(seedClient, options.files)
  const errors: unknown[] = []
  const notices: WorkerProcessMessage[] = []
  const chunks: string[] = []

  const { targetArgs, targetEnv } = registerCommandPrograms(registry, options)
  const workerUrl = new URL("./exec-node-worker.ts", import.meta.url).href
  const broker = new BrowserProcessBroker({
    reservations,
    identities,
    table,
    registry,
    onError: (error) => errors.push(error),
    processOwnerWorker: owner,
    filesystem: spawnableFilesystem(
      {
        connect(identity, park) {
          const cwd = spawnedCwds.get(identity.contextKey)
          spawnedCwds.delete(identity.contextKey)
          const stagedConn = staged.get(identity.laneId)
          staged.delete(identity.laneId)
          if (stagedConn) {
            park?.release()
            disposals.push(() => {
              stagedConn.dispose()
              releasePark(identity.laneId)
            })
            return stagedConn.client
          }
          if (park) parks.set(identity.laneId, park)
          const connected = connectTestVfsIdentity(identity, "tmpfs", cwd, park?.sab)
          disposals.push(() => {
            connected.dispose()
            releasePark(identity.laneId)
          })
          return connected.client
        },
        async reserveSuccessor(source, selection, cwd, park) {
          let successor: Awaited<ReturnType<typeof reserveTestVfsSuccessor>>
          try {
            successor = await reserveTestVfsSuccessor(source, selection, cwd, park?.sab)
          } catch (error) {
            park?.release()
            throw error
          }
          const laneId = successor.staged.identity.laneId
          if (park) parks.set(laneId, park)
          staged.set(laneId, successor.connection)
          const origRollback = successor.staged.rollback
          return {
            ...successor.staged,
            rollback: async () => {
              staged.delete(laneId)
              releasePark(laneId)
              await origRollback()
            },
          }
        },
        revokeLane: (identity) => settleTestExecLane(identity, "revoke-exec-lane"),
        async retirePredecessor(identity, successor) {
          await settleTestExecLane(identity, "retire-predecessor", successor)
          releasePark(identity.laneId)
        },
        revoke: revokeVfsIdentity,
        reap(identity) {
          releasePark(identity.laneId)
          revokeVfsIdentity(identity)
        },
        async quiesce(identity) {
          releasePark(identity.laneId)
        },
      },
      {
        attach(child) {
          if (child.cwd !== undefined) spawnedCwds.set(child.contextKey, child.cwd)
        },
      },
    ),
    launch: (context) =>
      broker.launchWorker(context, {
        worker: workerUrl,
        request: {
          module: context.module,
          args: context.request.argv,
          env: context.request.env,
        },
      }),
  })

  const descriptors = createStdioDescriptors()
  const rootTransport = createWorkerProcessTransport({ identity: identities.buffer, capacity: 16 })
  rootTransport.data = { filesystem: rootFs }
  const client = new WorkerProcessClient({
    transport: rootTransport,
    descriptors,
    codec: createRuntimeTerminalCodec({ descriptors, fallback: createWorkerPipeCodec() }),
    postMessage: (message) => notices.push(message),
  })

  try {
    await broker.adoptRuntimeRoot(rootTransport, {
      memory: [],
      output: (_fd, data) => {
        chunks.push(decoder.decode(data))
      },
    })
    const supervisor = await broker.ready()
    const initialFds = [
      { parent: 1, child: 1 },
      { parent: 2, child: 2 },
    ]
    if (options.inheritOutputAt !== undefined)
      initialFds.push({ parent: 1, child: options.inheritOutputAt })
    const initialRequest =
      options.mode === "spawn"
        ? {
            executable: "target",
            argv: targetArgs,
            env: targetEnv,
            cwd: options.cwd,
            job: -1,
            fds: initialFds,
          }
        : {
            executable: "caller",
            argv: ["caller"],
            env: {},
            cwd: "/",
            job: -1,
            fds: initialFds,
          }
    attachOwner(broker, client)
    const pid = await publishHostSpawn(client, rootTransport.pid, initialRequest)
    while (notices.length > 0) await broker.runtimeMessage(notices.shift()!, rootTransport.pid)
    await broker.admitted(pid)
    if (options.renameBeforeStart) renameFromOutside(seedClient, options.renameBeforeStart)
    await supervisor.start(pid)
    const record = table.require(pid)
    const result = await bounded(supervisor.waitForExit(rootTransport.pid, pid))
    await bounded(record.stopping!.complete)
    const files = readBackFiles(seedClient, options.readBack ?? [])
    return { result, output: chunks.join(""), errors, files }
  } finally {
    try {
      await broker.dispose()
    } finally {
      descriptors.dispose()
      seedClient.dispose()
      for (const dispose of disposals) dispose()
      reservations.dispose()
      restoreWorkers()
      disarmOwners()
    }
  }
}
