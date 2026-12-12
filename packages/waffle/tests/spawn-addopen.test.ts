import { expect, test } from "bun:test"
import { publishHostSpawn, type SpawnRequest } from "../adapter/host.js"
import {
  DescriptorTable,
  OpenDescription,
  SignalClaim,
  WorkerProcessClient,
} from "../adapter/worker.js"
import { EACCES, ENOENT, ENOTCAPABLE } from "../core/control/errno.js"
import { RIGHTS_ALL, RIGHT_FD_READ, RIGHT_FD_WRITE } from "../core/rights.js"
import type { CommittedResource } from "../proc/owner/attachment.js"
import { planExactStage, type ExactStageResource } from "../proc/owner/exact-stage.js"
import { PipeController } from "../proc/pipes.js"
import type { StageFileAction } from "../vfs/kernel/process-table.js"
import { MAX_OPEN_FDS_PER_PROCESS } from "../vfs/kernel/slot-table.js"
import { TmpfsDriver } from "../vfs/tmpfs.js"
import type { CallerContext, InodeId } from "../vfs/types.js"
import { createExactOwnerHarness, exactRootSpawnRequest } from "./fixtures/exact-owner.js"

const duplicate = { kind: "dup2", oldFd: 9, newFd: 8 } as const
const writer = { fd: 9, reference: 1, rightsBase: RIGHT_FD_WRITE, rightsInheriting: 0n }
const reader = { fd: 9, reference: 1, rightsBase: RIGHT_FD_READ, rightsInheriting: 0n }

function open(targetFd: number, path: string, access: "read" | "write" = "read"): StageFileAction {
  return { kind: "open", targetFd, path, options: { access }, cloexec: false, nonBlock: false }
}

// Guest 9 and kernel 9 deliberately name different things.
const root = { kind: "vfs", resource: "directory", kernelFd: 9 } as const
const rootBinding = {
  fd: 3,
  reference: 0,
  rightsBase: RIGHTS_ALL,
  rightsInheriting: RIGHTS_ALL,
  preopen: "/",
}
const end = { pipeId: "writer", mode: "write", slot: 0, incarnation: 1 } as const
const pipes: ExactStageResource[] = [
  { kind: "pipe", reservation: { ...end, pid: 10 } },
  { kind: "deferred-pipe", end },
]

for (const pipe of pipes) {
  test(`addopen distinguishes the ${pipe.kind} guest target from the kernel slot, including after dup2`, () => {
    const plan = (actions: StageFileAction[]) =>
      planExactStage([rootBinding, writer], [root, pipe], actions)
    const self = open(9, "/dev/fd/9", "write")
    const replacement = { kind: "open", guestFd: 9, targetFd: 10, rootFd: 9 }
    expect(plan([self]).kernelActions[0]).toMatchObject(replacement)
    const shared = plan([duplicate, self])
    expect(shared.kernelActions.slice(0, 2)).toMatchObject([
      { kind: "guestDup2", oldFd: 9, newFd: 8 },
      replacement,
    ])
    expect(shared.slots.get(8)).toMatchObject({ originalIndex: 1, rightsBase: RIGHT_FD_WRITE })
  })
}

test("addopen releases a kernel slot on its last binding and reuses it in place", () => {
  const file = { kind: "vfs", resource: "file", kernelFd: 22 } as const
  const self = open(9, "/dev/fd/9")
  const single = planExactStage([rootBinding, reader], [root, file], [self])
  expect(single.kernelActions[0]).toMatchObject({
    kind: "open",
    guestFd: 9,
    targetFd: 22,
    rootFd: 9,
  })
  const shared = planExactStage(
    [rootBinding, reader, { ...reader, fd: 8 }],
    [root, file],
    [self, { kind: "close", fd: 8 }],
  )
  expect(shared.kernelActions.slice(0, 2)).toMatchObject([
    { kind: "open", guestFd: 9, targetFd: 23, rootFd: 9 },
    { kind: "close", fd: 22 },
  ])
})

test("addopen keeps a reused kernel slot occupied when allocation wraps", () => {
  const highRoot = { ...root, kernelFd: MAX_OPEN_FDS_PER_PROCESS - 1 }
  const file = { kind: "vfs", resource: "file", kernelFd: 0 } as const
  const plan = planExactStage(
    [rootBinding, reader],
    [highRoot, file],
    [open(9, "/first"), open(8, "/second")],
  )
  expect(plan.slots.get(9)).toMatchObject({ kernelFd: 0 })
  expect(plan.slots.get(8)).toMatchObject({ kernelFd: 1 })
})

test("repeated addopen replacements still fit in one staging request", async () => {
  const h = await createExactOwnerHarness()
  try {
    const rootKfd = await h.parentVfs.open("/", { access: "read", directory: true })
    // These opens fit in the existing lane. Separate close actions would overflow it.
    const stageActions = Array.from({ length: 1000 }, () => open(9, "/dev/null"))
    expect(await h.submitSpawn(exactRootSpawnRequest(rootKfd, { stageActions }))).toBeGreaterThan(0)
    expect(h.payloads[0]!.transport.bindings.map((b) => b.fd)).toEqual([3, 9])
  } finally {
    await h.dispose()
  }
})

test("addopen through the owner matches Linux for a pipe and its duplicate", async () => {
  const h = await createExactOwnerHarness()
  const pipe = new PipeController({ capacity: 1024, registry: h.pipeRegistry })
  const read = pipe.retain(h.rootTransport.pid, "read")
  const write = pipe.retain(h.rootTransport.pid, "write")
  try {
    h.registerPipe(pipe, write)
    const { id, mode, slot, incarnation } = write.handle()
    const rootKfd = await h.parentVfs.open("/", { access: "read", directory: true })
    const request = exactRootSpawnRequest(rootKfd)
    request.bindings.push(writer)
    request.resources.push({ kind: "pipe", pipeId: id, mode, slot, incarnation })
    const spawn = (...stageActions: StageFileAction[]) =>
      h.submitSpawn({ ...request, stageActions })
    const self = open(9, "/dev/fd/9", "write")
    const registered = h.pipeRegistry.processCount

    // Same rows as fixtures/libc-posix-spawn-exec.c.
    expect(await spawn(self)).toBe(-ENOENT)
    expect(await spawn(duplicate, self)).toBe(-ENOENT)
    expect(await spawn(duplicate, { kind: "close", fd: 9 }, self)).toBe(-ENOENT)
    expect(h.payloads).toHaveLength(0)
    expect(h.pipeRegistry.processCount).toBe(registered)
    expect(write.write([Uint8Array.of(42)])).toBe(1)
    const byte = new Uint8Array(1)
    expect(read.read([byte])).toBe(1)
    expect(byte[0]).toBe(42)

    expect(await spawn(duplicate, open(9, "/dev/fd/8", "write"))).toBeGreaterThan(0)
    const { bindings, resources } = h.payloads[0]!.transport
    const surviving = bindings.find((b) => b.fd === 8)!
    expect(surviving.rightsBase).toBe(RIGHT_FD_WRITE)
    expect(bindings.find((b) => b.fd === 9)).toMatchObject({
      reference: surviving.reference,
      rightsBase: RIGHT_FD_WRITE,
    })
    expect(resources[surviving.reference]).toMatchObject({
      kind: "pipe",
      reservation: { pipeId: id },
    })
    expect(h.errors).toEqual([])
  } finally {
    for (const resource of h.payloads.flatMap(
      (payload) => payload.transport.resources as CommittedResource[],
    )) {
      if (resource.kind === "pipe") pipe.release(resource.reservation)
    }
    write.close()
    read.close()
    await h.dispose()
  }
})

test("addopen hides a shared VFS target, preserves the other binding and rolls back on error", async () => {
  const h = await createExactOwnerHarness()
  try {
    const rootKfd = await h.parentVfs.open("/", { access: "read", directory: true })
    const fileKfd = await h.parentVfs.open("/file", { access: "readwrite", create: true })
    const parent = h.processTable.requireProcess(100).fds
    const original = parent.get(fileKfd)!.ofd
    const request = exactRootSpawnRequest(rootKfd)
    request.resources.push({ kind: "vfs", resource: "file", kernelFd: fileKfd })
    request.bindings.push(reader, { ...reader, fd: 8 })
    const spawn = (...stageActions: StageFileAction[]) =>
      h.submitSpawn({ ...request, stageActions })
    expect(await spawn(open(9, "/proc/self/fd/9"), { kind: "close", fd: 99 })).toBe(-ENOENT)
    expect(h.payloads).toHaveLength(0)
    expect(parent.get(fileKfd)!.ofd).toBe(original)
    expect(original.refCount).toBe(1)

    expect(await spawn(open(9, "/proc/self/fd/8"))).toBeGreaterThan(0)
    const child = h.payloads[0]!
    const alias = child.transport.bindings.find((b) => b.fd === 8)!
    expect(alias).toMatchObject({ reference: 1, rightsBase: RIGHT_FD_READ })
    expect(h.processTable.requireProcess(child.contextKey).fds.get(fileKfd)!.ofd).toBe(original)
    expect(child.transport.bindings.find((b) => b.fd === 9)!.reference).not.toBe(alias.reference)
  } finally {
    await h.dispose()
  }
})

type OwnerHarness = Awaited<ReturnType<typeof createExactOwnerHarness>>

async function watchLookup<T>(h: OwnerHarness, sample: () => T): Promise<T[]> {
  const observed: T[] = []
  class LookupProbe extends TmpfsDriver {
    override async lookup(caller: CallerContext, dir: InodeId, name: Uint8Array) {
      observed.push(sample())
      return super.lookup(caller, dir, name)
    }
  }
  await h.engine.mount({ at: "/probe", driver: new LookupProbe(), createMountPoint: true })
  return observed
}

test("addopen drops the child's last reference before leaf lookup, even for the root", async () => {
  const h = await createExactOwnerHarness()
  try {
    const rootKfd = await h.parentVfs.open("/", { access: "read", directory: true })
    const fileKfd = await h.parentVfs.open("/file", { access: "readwrite", create: true })
    const parent = h.processTable.requireProcess(100).fds
    const directory = parent.get(rootKfd)!.ofd
    const file = parent.get(fileKfd)!.ofd
    const observed = await watchLookup(h, () => [directory.refCount, file.refCount])
    const request = exactRootSpawnRequest(rootKfd)
    request.resources.push({ kind: "vfs", resource: "file", kernelFd: fileKfd })
    request.bindings.push(reader)
    const spawn = (fd: number) =>
      h.submitSpawn({ ...request, stageActions: [open(fd, "/probe/missing")] })
    expect(await spawn(9)).toBe(-ENOENT)
    expect(observed[0]).toEqual([2, 1])
    observed.length = 0
    expect(await spawn(3)).toBe(-ENOENT)
    expect(observed[0]).toEqual([1, 2])
    expect([directory.refCount, file.refCount]).toEqual([1, 1])
    expect(h.payloads).toHaveLength(0)

    const stageActions = [open(9, "/probe"), open(8, "/dev/fd/9")]
    expect(await h.submitSpawn({ ...request, stageActions })).toBeGreaterThan(0)
    const child = h.payloads[0]!
    const replacement = h.processTable.requireProcess(child.contextKey).fds.get(fileKfd)!.ofd
    expect(replacement).not.toBe(file)
    expect(replacement.refCount).toBe(2)
    expect(parent.get(fileKfd)!.ofd).toBe(file)
  } finally {
    await h.dispose()
  }
})

test("addopen can replace its authorizing root once, after kernel validation", async () => {
  const h = await createExactOwnerHarness()
  try {
    await h.parentVfs.mkdir("/sub", 0o755)
    const sub = await h.parentVfs.open("/sub", { access: "read", directory: true })
    const rootKfd = await h.parentVfs.open("/", { access: "read", directory: true })
    const spawn = (fd: number, ...stageActions: StageFileAction[]) =>
      h.submitSpawn(exactRootSpawnRequest(fd, { stageActions }))
    const replace = open(3, "/dev/null")
    expect(await spawn(sub, replace)).toBe(-EACCES)
    expect(await spawn(rootKfd, open(3, "/dev/fd/3"))).toBe(-ENOENT)
    expect(await spawn(rootKfd, replace, open(4, "/dev/null"))).toBe(-ENOTCAPABLE)
    expect(h.payloads).toHaveLength(0)
    expect(await spawn(rootKfd, replace)).toBeGreaterThan(0)
    const { bindings } = h.payloads[0]!.transport
    expect(bindings.map((b) => b.fd)).toEqual([3])
    expect(bindings[0]!.preopen).toBeUndefined()
    expect(h.processTable.requireProcess(100).fds.get(rootKfd)!.ofd.refCount).toBe(1)
  } finally {
    await h.dispose()
  }
})

function hostFileClient(h: OwnerHarness, descriptors: DescriptorTable, fd: number) {
  descriptors.addAt(
    fd,
    new OpenDescription({ kind: "file", handle: fd, append: false, fdflags: 0 }),
    {
      rightsBase: RIGHTS_ALL,
      rightsInheriting: 0n,
    },
  )
  return new WorkerProcessClient({
    transport: h.rootTransport,
    processOwner: h.processOwner,
    descriptors,
    signalClaim: SignalClaim.MAIN,
    codec: {
      export: () => ({ kind: "filesystem", resource: "file", kernelFd: fd }),
      import() {
        throw new Error("No worker starts in this test")
      },
      discard() {},
    },
    postMessage() {},
    registerRevocation: () => () => {},
  })
}

// A typed host can supply file actions with explicit descriptor bindings. The
// action targets a kernel number, which can differ from the mapped source.
for (const exactDescriptors of [undefined, false]) {
  test(`host addopen closes only the staged target with exactDescriptors ${exactDescriptors}`, async () => {
    const h = await createExactOwnerHarness()
    const descriptors = new DescriptorTable()
    try {
      const fd = await h.parentVfs.open("/old", { access: "readwrite", create: true })
      const parent = h.processTable.requireProcess(100).fds
      const original = parent.require(fd).ofd
      const counts = await watchLookup(h, () => original.refCount)
      const client = hostFileClient(h, descriptors, fd)
      const spawn = (child: number, ...fileActions: StageFileAction[]) => {
        counts.length = 0
        const request: SpawnRequest = {
          executable: "/bin/child",
          argv: ["child"],
          env: {},
          cwd: "/",
          job: 20,
          fds: [{ parent: fd, child }],
          fileActions,
          ...(exactDescriptors === undefined ? {} : { exactDescriptors }),
        }
        return publishHostSpawn(client, h.rootTransport.pid, request)
      }
      const missing = open(fd, "/probe/missing")
      const dup = { kind: "dup2", oldFd: fd, newFd: 8 } as const
      await expect(spawn(fd, missing)).rejects.toMatchObject({ errno: ENOENT })
      expect(counts[0]).toBe(1)
      await expect(spawn(fd, dup, missing)).rejects.toMatchObject({ errno: ENOENT })
      expect(counts[0]).toBe(2)
      expect(original.refCount).toBe(1)
      expect(h.payloads).toHaveLength(0)

      const create = (targetFd: number, path: string): StageFileAction => ({
        kind: "open",
        targetFd,
        path,
        options: { access: "readwrite", create: true },
        cloexec: false,
        nonBlock: false,
      })
      expect(await spawn(fd, create(fd, "/probe/new"))).toBeGreaterThan(0)
      expect(counts[0]).toBe(1)
      const first = h.processTable.requireProcess(h.payloads[0]!.contextKey).fds
      expect(first.require(fd).ofd).not.toBe(original)

      // Replacing guest 9 must leave its distinct kernel source usable by a later dup2.
      expect(fd).not.toBe(9)
      expect(await spawn(9, create(9, "/probe/remapped"), dup)).toBeGreaterThan(0)
      expect(counts[0]).toBe(2)
      const remapped = h.processTable.requireProcess(h.payloads[1]!.contextKey).fds
      expect(remapped.require(8).ofd).toBe(original)
      expect(remapped.require(9).ofd).not.toBe(original)
      expect(parent.require(fd).ofd).toBe(original)
      expect(h.errors).toEqual([])
    } finally {
      descriptors.dispose()
      await h.dispose()
    }
  })
}
