import { expect, test } from "bun:test"
import { createRuntimeTerminalCodec } from "../browser/runtime-terminals.js"
import { SUCCESS } from "../core/control/errno.js"
import { DescriptorTable, type Stream } from "../core/descriptors.js"
import { RIGHT_FD_READ, RIGHT_FD_WRITE, RIGHT_PATH_OPEN } from "../core/rights.js"
import {
  RowPublishKind,
  createDirectoryLifetime,
  directoryState,
  publishReservedDirectoryRow,
  releaseDirectoryStampUnit,
} from "../proc/directory.js"
import { createFilesystemDescriptorCodec, installWorkerBindings } from "../proc/filesystem-codec.js"
import {
  type CommittedResource,
  joinSpawnResources,
  splitSpawnResources,
} from "../proc/owner/attachment.js"
import { exportExactSpawnBindings, prepareExactExec } from "../proc/owner/exact-bindings.js"
import { reserveForkChild } from "../proc/owner/fork.js"
import type { LaneKernel } from "../proc/owner/kernel-lane.js"
import {
  buildOwnerLaunchTransport,
  checkedRequest,
  materializeStagedBindings,
  prepareSpawnResources,
  runStagePhase,
  type PreparedStage,
} from "../proc/owner/spawn.js"
import { JobLifetime } from "../proc/types.js"
import { createWorkerProcessTransport, type WorkerProcessTransport } from "../proc/worker-client.js"
import { createWorkerPipeCodec } from "../proc/worker-pipes.js"
import { VfsRuntimeClient, type VfsIdentity } from "../vfs/runtime-bridge.js"
import { IdentityCounter } from "../vfs/transport/lane-layout.js"
import { withForkLane } from "./fixtures/continuation-stage.js"
import { type RelayLanes, TEST_CAP_MS, withRelayLanes } from "./fixtures/relay-lanes.js"
import { makeS2a2OwnerEnv } from "./fixtures/s2a2-harness.js"

const continuing = { dropCloexec: false } as const
const stdout = 1
const alias = 12
const preopen = 10
const reserved = 15

function describe(lanes: RelayLanes, pid: number) {
  const descriptors = lanes.a.wasi.descriptors
  const codec = createRuntimeTerminalCodec({
    descriptors,
    fallback: createWorkerPipeCodec({ fallback: createFilesystemDescriptorCodec(lanes.a.fs) }),
  })
  const exported = exportExactSpawnBindings(descriptors, undefined, codec, pid, continuing)
  const { resources, launchData, attachment } = splitSpawnResources(exported.resources, undefined)
  const request = checkedRequest({
    executable: "/bin/sh",
    argv: ["sh"],
    env: { HOME: "/usr" },
    cwd: "/",
    fds: [],
    job: 1,
    exactDescriptors: true,
    bindings: exported.bindings,
    resources,
    launchData,
  })
  return { request, attachment }
}

async function stageBindings(lanes: RelayLanes, kernel: LaneKernel, childContext: number) {
  const { image, root } = makeS2a2OwnerEnv({ contextKey: lanes.identity.contextKey })
  const child = reserveForkChild(image.root)
  const job = directoryState(root).job
  const { request, attachment } = describe(lanes, root.pid)
  Atomics.store(new Int32Array(image.root.vfsAllocator), IdentityCounter.NEXT_CONTEXT, childContext)
  const prepared = prepareSpawnResources(
    image,
    child.pid,
    job,
    JobLifetime.INDEPENDENT,
    "process",
    "/",
    "/group",
    request,
  )
  const stage: PreparedStage = {}
  const host = {
    kernel,
    launch() {
      throw new Error("no launch")
    },
    report(error: unknown) {
      throw error
    },
  }
  await runStagePhase(image, prepared, undefined, true, host, stage, continuing)
  const { bindings, resources } = materializeStagedBindings(image, prepared, stage)
  expect(prepared.reservations).toHaveLength(0)
  const joined = joinSpawnResources(
    resources as CommittedResource[],
    attachment,
    () => {
      throw new Error("kernel already reserved this pipe")
    },
    bindings,
  )
  const attached = await lanes.sharedFs.attachSpawned(lanes.identity, {
    contextKey: prepared.contextKey,
    cloned: true,
    parentContextKey: image.contextKey,
    parentCaller: lanes.identity.caller,
    task: { taskPid: child.pid },
  })
  const published = publishReservedDirectoryRow(
    root,
    child.slot,
    child.pid,
    { kind: RowPublishKind.RESTORE, failed: () => false },
    { contextKey: prepared.contextKey },
  )
  const transport = buildOwnerLaunchTransport(image, published, prepared, "/", bindings, joined)
  attached.publish()
  releaseDirectoryStampUnit(published.stamp)
  return {
    identity: attached.identity as VfsIdentity,
    transport: { ...transport, lifetime: createDirectoryLifetime(child.directory, child.pid) },
  }
}

function terminalSink(table: DescriptorTable, fs: VfsRuntimeClient, chunks: string[]) {
  return createRuntimeTerminalCodec({
    fallback: createFilesystemDescriptorCodec(fs, {
      importEndpoint: (fd) => table.adoptEndpoint(fd),
    }),
    output: {
      writable: () => true,
      tryWrite(target, buffers) {
        expect(target).toBe(stdout)
        let written = 0
        for (const buffer of buffers) {
          chunks.push(new TextDecoder().decode(buffer))
          written += buffer.byteLength
        }
        return written
      },
    },
  })
}

function checkInstalled(parent: DescriptorTable, child: DescriptorTable, chunks: string[]) {
  expect(child.get(alias)!.description).toBe(child.get(stdout)!.description)
  expect(child.closeOnExec(alias)).toBe(true)
  expect(child.closeOnExec(stdout)).toBe(false)
  expect(child.get(preopen)?.preopen).toBe("/")
  expect(child.get(preopen)?.rightsInheriting).toBe(RIGHT_FD_READ)
  expect(child.get(3)).toBeUndefined()
  expect(parent.setCloexec(alias, false)).toBe(SUCCESS)
  expect(child.closeOnExec(alias)).toBe(true)
  expect(child.setCloexec(stdout, true)).toBe(SUCCESS)
  expect(parent.closeOnExec(stdout)).toBe(false)
  expect(child.setCloexec(stdout, false)).toBe(SUCCESS)
  const stream = child.get(alias)!.resource as Stream
  expect(stream.write([new TextEncoder().encode("restored")])).toBe(8)
  expect(chunks).toEqual(["restored"])
  expect(child.dupFrom(stdout, reserved, false)).toBe(reserved + 1)
}

async function checkNextExec(lanes: RelayLanes, identity: VfsIdentity, child: DescriptorTable) {
  const { entries } = prepareExactExec(child)
  const streams = entries.flatMap(({ fd, descriptor }, reference) =>
    descriptor.resource.kind === "terminal" ? [{ fd, reference }] : [],
  )
  const successor = await lanes.sharedFs.reserveSuccessor(identity, { fds: [], streams })
  try {
    const snapshot = await successor.populate()
    const fds = snapshot!.slots.map((slot) => slot.fd)
    expect(fds).toContain(stdout)
    expect(fds).not.toContain(alias)
    expect(fds).toContain(reserved + 1)
    expect(child.closeOnExec(alias)).toBe(true)
  } finally {
    await successor.rollback()
  }
}

async function installFork(lanes: RelayLanes, kernel: LaneKernel, childContext: number) {
  const { identity, transport } = await stageBindings(lanes, kernel, childContext)
  const fs = new VfsRuntimeClient(lanes.sharedFs.connect(identity))
  const child = new DescriptorTable()
  const chunks: string[] = []
  try {
    child.attachKernelControl(fs.descriptorControl)
    ;(await fs.relayedEndpoints())(child, {
      wake: lanes.wake,
      checkActive() {},
      interrupted: () => false,
    })
    installWorkerBindings(transport, child, terminalSink(child, fs, chunks))
    checkInstalled(lanes.a.wasi.descriptors, child, chunks)
    await checkNextExec(lanes, identity, child)
  } finally {
    child.dispose()
    fs.dispose()
  }
}

test(
  "host-binding: restore installs exact aliases, a restricted preopen and a shared pipe",
  async () => {
    await withRelayLanes(async (lanes) => {
      const parent = lanes.a.wasi.descriptors
      parent.reserve(reserved)
      expect(parent.moveTo(3, preopen)).toBe(true)
      expect(parent.setRights(preopen, RIGHT_PATH_OPEN, RIGHT_FD_READ)).toBe(SUCCESS)
      expect(parent.dupFrom(stdout, alias, true)).toBe(alias)
      const pipe = lanes.pipe()
      expect(parent.moveTo(pipe.read, 6)).toBe(true)
      await withForkLane(lanes.sharedFs, lanes.identity, (kernel, request) =>
        installFork(lanes, kernel, request.childContext),
      )
    })
  },
  TEST_CAP_MS,
)

test("a malformed flag refuses the entire binding list before the first import", () => {
  const table = new DescriptorTable()
  const value = { fd: stdout, reference: 0, rightsBase: RIGHT_FD_WRITE, rightsInheriting: 0n }
  const transport = {
    ...createWorkerProcessTransport(),
    resources: [{}],
    bindings: [value, { ...value, fd: alias, cloexec: 1 }],
  } as unknown as WorkerProcessTransport
  let imports = 0
  const codec = {
    export() {
      throw new Error("unexpected export")
    },
    import() {
      imports++
      throw new Error("unexpected import")
    },
    discard() {},
  }
  expect(() => installWorkerBindings(transport, table, codec)).toThrow("close-on-exec")
  expect(imports).toBe(0)
  expect(table.snapshotAll()).toEqual([])
})

test(
  "a later install failure restores the previous stream and its descriptor flag",
  async () => {
    await withRelayLanes(async ({ a }) => {
      const table = a.wasi.descriptors
      const previous = table.get(stdout)!.description
      expect(table.setCloexec(stdout, true)).toBe(SUCCESS)
      table.reserve(reserved)
      const transport = createWorkerProcessTransport()
      const binding = { fd: stdout, reference: 0, rightsBase: RIGHT_FD_WRITE, rightsInheriting: 0n }
      transport.bindings = [binding, { ...binding, fd: reserved, cloexec: true }]
      transport.resources = [{ kind: "web-terminal", target: 2 }]
      expect(() => installWorkerBindings(transport, table, terminalSink(table, a.fs, []))).toThrow()
      expect(table.get(stdout)?.description).toBe(previous)
      expect(table.closeOnExec(stdout)).toBe(true)
      expect(table.get(reserved)).toBeUndefined()
      expect(table.dupFrom(stdout, reserved, false)).toBe(reserved + 1)
    })
  },
  TEST_CAP_MS,
)
