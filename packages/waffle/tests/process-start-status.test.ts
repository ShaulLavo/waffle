import { captureNativeReturn } from "../proc/observation.ts"
import { afterEach, expect, test } from "bun:test"
import { DescriptorTable } from "../core/descriptors.js"
import { Wasi } from "../core/wasi.js"
import { TestVfs as MemFS } from "./vfs-test-fs.js"
import type { ProcessService } from "../proc/abi.js"

import type { ProcessContext } from "../proc/types.js"
import { createOwnerCommits } from "./owner-harness.js"
import { ownedSupervisor, type ProcessRealm } from "./support/owned-supervisor.js"
import { isolatedProcess } from "./fixtures/isolated-process.js"
import { SignalClaim } from "../proc/signals.js"

const isolated = await isolatedProcess()
const Atomics = isolated.atomics
const { ProcessABI } = isolated.load<typeof import("../proc/abi.js")>("abi")
const { controlLoad, controlStore } = isolated.load<typeof import("../proc/control.js")>("control")
const { claimOutcome, markStarted, readOutcome, startStatus } =
  isolated.load<typeof import("../proc/outcome.js")>("outcome")
const { ExecutableRegistry } = isolated.load<typeof import("../proc/registry.js")>("registry")
const { ProcessSupervisor } = isolated.load<typeof import("../proc/supervisor.js")>("supervisor")
const { ProcessTable } = isolated.load<typeof import("../proc/table.js")>("table")
const { ProcessError } = isolated.load<typeof import("../proc/types.js")>("types")
const {
  createWorkerProcessTransport,
  WorkerProcessClient,
  workerProcessState,
  confirmWorkerProcessJob,
} = isolated.load<typeof import("../proc/worker-client.js")>("worker-client")
const { publishHostSpawn } =
  isolated.load<typeof import("../proc/owner/host-spawn.js")>("owner/host-spawn")
const { WorkerProcessBroker } =
  isolated.load<typeof import("../proc/worker-broker.js")>("worker-broker")
const { ProcessIdentityAllocator } = isolated.load<typeof import("../proc/identity.js")>("identity")

const module = new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]))
const request = { executable: "fixture", argv: [], env: {}, cwd: "/", job: 0, fds: [] }
const codec = {
  export(): never {
    throw new Error("unused")
  },
  import(): never {
    throw new Error("unused")
  },
  discard() {},
}
const realm: ProcessRealm = {
  ProcessSupervisor,
  ProcessTable,
  ProcessIdentityAllocator,
  WorkerProcessBroker,
  WorkerProcessClient,
  createWorkerProcessTransport,
  workerProcessState,
  publishHostSpawn,
}
const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
})

/**
 * A child spawned through the process owner and admitted by the page broker, all in the isolated
 * graph so the tests' `Atomics` seam sees every outcome operation. The broker starts it.
 */
async function fixture(
  options: {
    quiesce?(): Promise<void>
    launch?(context: ProcessContext): void
    canConfirmExit?(): boolean
    startFailed?(pid: number, error: unknown): void
  } = {},
) {
  const registry = new ExecutableRegistry()
  registry.register("fixture", { module, adapter: "preview1" })
  const owned = ownedSupervisor(
    {
      registry,
      quiesce: options.quiesce,
      canConfirmExit: options.canConfirmExit,
      startFailed: options.startFailed,
      launch(context) {
        options.launch?.(context)
        return { terminate() {} }
      },
    },
    64,
    realm,
  )
  cleanups.push(() => owned.dispose())
  const { supervisor, root } = owned
  const pid = await owned.spawn(request)
  const memory = new WebAssembly.Memory({ initial: 1 }),
    wake = new Int32Array(new SharedArrayBuffer(4))
  function abi(
    service: ProcessService = supervisor,
    wait?: (
      milliseconds: number,
      word: import("../proc/control.js").ControlCells,
      expected: number,
    ) => void,
  ) {
    return new ProcessABI({
      processIdentity: supervisor.get(root)!.processIdentity,
      memory,
      wake,
      descriptors: supervisor.get(root)!.image.descriptors,
      fs: new MemFS(),
      pid: root,
      signals: supervisor.get(root)!,
      service,
      wait,
    })
  }
  return { supervisor, root, pid, memory, wake, abi, dispose: () => owned.dispose() }
}

for (const [error, errno] of [
  ["ENOENT", 44],
  ["EACCES", 2],
  ["ENOTDIR", 54],
  ["ENOEXEC", 45],
  ["ENOMEM", 48],
  ["EAGAIN", 6],
  ["EIO", 29],
] as const) {
  test(`start_status observes ${error} repeatedly before its cleanup fence without collecting`, async () => {
    let release!: () => void
    const fence = new Promise<void>((resolve) => {
      release = resolve
    })
    const f = await fixture({ quiesce: () => fence }),
      abi = f.abi()
    try {
      expect(abi.imports.start_status!(f.pid)).toBe(-6)
      f.supervisor.failStart(f.pid, Object.assign(new Error("startup"), { code: error }))
      expect(abi.imports.start_status!(f.pid)).toBe(errno)
      expect(abi.imports.start_status!(f.pid)).toBe(errno)
      expect(f.supervisor.wait(f.root, f.pid)).toBeNull()
      const view = new DataView(f.memory.buffer)
      view.setUint32(0, 6, true)
      view.setUint32(4, f.pid, true)
      expect(abi.imports.poll!(0, 1, 0, 96)).toBe(1)
      expect(abi.imports.start_status!(f.pid)).toBe(errno)
      const finished = f.supervisor.waitForExit(f.root, f.pid)
      release()
      await finished
      expect(abi.imports.start_status!(f.pid)).toBe(errno)
      expect(abi.imports.waitid!(1, f.pid, 5, 64)).toBe(0)
      expect(abi.imports.start_status!(f.pid)).toBe(-12)
    } finally {
      release()
      await fence
      f.dispose()
    }
  })
}

for (const status of [0, 126, 127])
  test(`entry remains successful after immediate exit ${status}`, async () => {
    const f = await fixture({
        launch(context) {
          expect(context.started()).toBe(true)
          context.exit(status)
        },
      }),
      abi = f.abi()
    try {
      await f.supervisor.start(f.pid)
      expect(abi.imports.start_status!(f.pid)).toBe(0)
      expect(abi.imports.waitid!(1, f.pid, 5, 64)).toBe(0)
      const view = new DataView(f.memory.buffer)
      expect([view.getInt32(68, true), view.getInt32(72, true)]).toEqual([1, status])
      expect(abi.imports.start_status!(f.pid)).toBe(-12)
    } finally {
      f.dispose()
    }
  })

test("launch handle acquisition is not successful entry, and non-child authority matches wait", async () => {
  const f = await fixture(),
    abi = f.abi()
  try {
    await f.supervisor.start(f.pid)
    expect(abi.imports.start_status!(f.pid)).toBe(-6)
    expect(abi.imports.start_status!(f.root)).toBe(-12)
    expect(abi.imports.start_status!(99999)).toBe(-12)
    f.supervisor.kill(f.pid, 9)
    expect(f.supervisor.started(f.pid)).toBe(false)
    expect(abi.imports.start_status!(f.pid)).toBe(-11)
    expect(f.supervisor.wait(f.root, f.pid)).toEqual({ kind: "signaled", code: 9, status: 137 })
  } finally {
    f.dispose()
  }
})

test("a host failure racing entry is an ordinary execution failure, not a late spawn error", async () => {
  const diagnostics: unknown[] = []
  const f = await fixture({
      startFailed(_pid, error) {
        diagnostics.push(error)
      },
    }),
    original = Atomics.compareExchange
  let raced = false
  Atomics.compareExchange = ((
    array: BigInt64Array,
    index: number,
    expected: bigint,
    replacement: bigint,
  ) => {
    const outcome = f.supervisor.get(f.pid)!.outcome
    if (!raced && array.buffer === outcome.buffer && (replacement & 3n) === 3n) {
      raced = true
      expect(f.supervisor.started(f.pid)).toBe(true)
    }
    return original(array, index, expected, replacement)
  }) as typeof Atomics.compareExchange
  try {
    f.supervisor.failStart(f.pid, new Error("host failed during handoff"))
  } finally {
    Atomics.compareExchange = original
  }
  try {
    expect(raced).toBe(true)
    expect(diagnostics).toEqual([])
    expect(f.supervisor.startStatus(f.root, f.pid)).toBe(0)
    expect(f.supervisor.wait(f.root, f.pid)).toEqual({ kind: "exited", code: 126, status: 126 })
  } finally {
    f.dispose()
  }
})

for (const at of ["scan", "wait"] as const)
  test(`CHILD_START is level-triggered and cannot lose a publication during ${at}`, async () => {
    const f = await fixture()
    let raced = false,
      waits = 0
    const service = Object.create(f.supervisor) as ProcessService
    service.startStatus = (parent, pid) => {
      const status = f.supervisor.startStatus(parent, pid)
      if (at === "scan" && !raced) {
        raced = true
        f.supervisor.started(pid)
      }
      return status
    }
    const abi = f.abi(service, (_milliseconds, word, expected) => {
      waits++
      if (at === "wait" && !raced) {
        raced = true
        f.supervisor.started(f.pid)
      }
      // Atomics.wait observes a changed sequence and returns not-equal, never sleeps.
      expect(controlLoad(word, 0)).not.toBe(expected)
    })
    const view = new DataView(f.memory.buffer)
    view.setUint32(0, 6, true)
    view.setUint32(4, f.pid, true)
    view.setBigUint64(8, 42n, true)
    try {
      expect(abi.imports.poll!(0, 1, -1, 64)).toBe(1)
      expect({ raced, waits }).toEqual({ raced: true, waits: 1 })
      expect([
        view.getBigUint64(64, true),
        view.getUint32(72, true),
        view.getUint32(76, true),
      ]).toEqual([42n, 6, 0])
      expect(abi.imports.poll!(0, 1, 0, 64)).toBe(1)
      f.supervisor.exit(f.pid, 23)
      expect(abi.imports.poll!(0, 1, 0, 64)).toBe(1)
      expect(abi.imports.start_status!(f.pid)).toBe(0)
      expect(abi.imports.waitid!(1, f.pid, 5, 96)).toBe(0)
      expect(abi.imports.poll!(0, 1, 0, 64)).toBe(-12)
    } finally {
      f.dispose()
    }
  })

test("a reused process slot rejects stale startup read, mark and claim without affecting its successor", async () => {
  const root = createWorkerProcessTransport({ capacity: 2 }),
    descriptors = new DescriptorTable(),
    owner = createOwnerCommits(root)
  const parent = new WorkerProcessClient({
    signalClaim: SignalClaim.MAIN,
    transport: root,
    descriptors,
    codec,
    postMessage() {},
    processOwner: owner.channel(root),
  })
  const childDescriptors = new DescriptorTable()
  try {
    const pid = await publishHostSpawn(parent, parent.pid, request),
      oldTransport = owner.transport(pid)
    const state = workerProcessState(oldTransport),
      child = new WorkerProcessClient({
        transport: oldTransport,
        descriptors: childDescriptors,
        codec,
        postMessage() {},
      })
    expect(parent.startStatus(parent.pid, pid)).toBe(-6)
    const before = controlLoad(parent.wake, 0)
    expect(child.started()).toBe(true)
    expect(controlLoad(parent.wake, 0)).toBeGreaterThan(before)
    expect(parent.startStatus(parent.pid, pid)).toBe(0)
    expect(readOutcome(state.signals.outcome)).toBeNull()
    child.exit({ kind: "exited", code: 127 })
    captureNativeReturn(oldTransport)()
    controlStore(state.confirmed, 0, 1)
    confirmWorkerProcessJob(oldTransport)
    expect(parent.wait(parent.pid, pid)).toEqual({ kind: "exited", code: 127, status: 127 })
    parent.waitJob(parent.pid, state.job)
    const next = await publishHostSpawn(parent, parent.pid, request),
      nextTransport = owner.transport(next)
    expect(nextTransport.slot).toBe(oldTransport.slot)
    expect(next).not.toBe(pid)
    expect(parent.startStatus(parent.pid, next)).toBe(-6)
    for (const operation of [
      () => startStatus(state.signals.outcome),
      () => markStarted(state.signals.outcome),
      () => claimOutcome(state.signals.outcome, { kind: "exited", code: 42 }),
    ]) {
      expect(operation).toThrow(ProcessError)
    }
    expect(() => parent.startStatus(parent.pid, pid)).toThrow(ProcessError)
    expect(parent.startStatus(parent.pid, next)).toBe(-6)
  } finally {
    childDescriptors.dispose()
    descriptors.dispose()
    owner.dispose()
  }
})

test("Wasi entry callback runs after memory setup, directly before _start", () => {
  const fs = new MemFS(),
    order: string[] = []
  const wasi = new Wasi({
    args: [],
    env: {},
    fs,
    preopens: {},
    stdout() {},
    stderr() {},
    sleep() {},
  })
  const memory = new WebAssembly.Memory({ initial: 1 })
  try {
    const instance = {
      exports: {
        memory,
        _start() {
          order.push("entry")
        },
      },
    } as unknown as WebAssembly.Instance
    expect(
      wasi.start(instance, () => {
        order.push("commit")
      }),
    ).toBe(0)
    expect(order).toEqual(["commit", "entry"])
    const invalid = {
      exports: {
        _start() {
          throw new Error("must not run")
        },
      },
    } as unknown as WebAssembly.Instance
    expect(() => wasi.start(invalid, () => order.push("bad commit"))).toThrow("memory")
    const missingStart = { exports: { memory } } as unknown as WebAssembly.Instance
    expect(() => wasi.start(missingStart, () => order.push("bad commit"))).toThrow("_start")
    const freshMemory = new WebAssembly.Memory({ initial: 1 })
    const allocation = WeakMap.prototype.set
    let failed: unknown
    WeakMap.prototype.set = function (key: object, value: unknown) {
      if (key === freshMemory) throw new RangeError("memory view setup failed")
      return allocation.call(this, key, value)
    }
    try {
      wasi.start(
        { exports: { memory: freshMemory, _start() {} } } as unknown as WebAssembly.Instance,
        () => order.push("bad commit"),
      )
    } catch (error) {
      failed = error
    } finally {
      WeakMap.prototype.set = allocation
    }
    expect(failed).toBeInstanceOf(RangeError)
    expect((failed as Error).message).toBe("memory view setup failed")
    expect(order).toEqual(["commit", "entry"])
  } finally {
    wasi.descriptors.dispose()
  }
})

for (const winner of ["failed-executor", "guest-exit"] as const)
  test(`post-entry host failure fences ${winner} without discarding the real exit acknowledgement gate`, async () => {
    let fenced = 0,
      acknowledge = false,
      raced = false
    const original = Atomics.compareExchange
    let f: Awaited<ReturnType<typeof fixture>>
    try {
      f = await fixture({
        canConfirmExit: () => acknowledge,
        quiesce: async () => {
          fenced++
        },
        // The broker starts the child during admission, so entry arms the race, and it stays armed
        // until start settles the launcher's rejection.
        launch(context) {
          Atomics.compareExchange = ((
            array: BigInt64Array,
            index: number,
            expected: bigint,
            replacement: bigint,
          ) => {
            const outcome = context.outcome
            if (
              winner === "guest-exit" &&
              !raced &&
              array.buffer === outcome.buffer &&
              (replacement & 3n) === 1n
            ) {
              raced = true
              claimOutcome(outcome, { kind: "exited", code: 42 })
            }
            return original(array, index, expected, replacement)
          }) as typeof Atomics.compareExchange
          context.started()
          throw new Error("launcher rejected after entry")
        },
      })
      await f.supervisor.start(f.pid)
    } finally {
      Atomics.compareExchange = original
    }
    try {
      expect(f.supervisor.startStatus(f.root, f.pid)).toBe(0)
      if (winner === "guest-exit") {
        expect(raced).toBe(true)
        expect(fenced).toBe(0)
        expect(f.supervisor.get(f.pid)!.revoked).toBe(false)
        expect(f.supervisor.wait(f.root, f.pid)).toBeNull()
        acknowledge = true
        f.supervisor.exit(f.pid, 42)
      }
      const result = await f.supervisor.waitForExit(f.root, f.pid)
      expect(fenced).toBe(1)
      expect(result).toEqual({
        kind: "exited",
        code: winner === "guest-exit" ? 42 : 126,
        status: winner === "guest-exit" ? 42 : 126,
      })
    } finally {
      f.dispose()
    }
  })

for (const adapter of ["worker", "supervisor"] as const)
  for (const operation of ["query", "poll"] as const)
    test(`${adapter} ${operation} reports ECHILD when another observer collects during its outcome read`, async () => {
      const transport = createWorkerProcessTransport(),
        descriptors = new DescriptorTable(),
        owner = createOwnerCommits(transport)
      const parent = new WorkerProcessClient({
        signalClaim: SignalClaim.MAIN,
        transport,
        descriptors,
        codec,
        postMessage() {},
        processOwner: owner.channel(transport),
      })
      const pid = await publishHostSpawn(parent, parent.pid, request),
        childTransport = owner.transport(pid),
        state = workerProcessState(childTransport)
      const registry = new ExecutableRegistry(),
        table = new ProcessTable(),
        supervisor = new ProcessSupervisor({
          registry,
          table,
          launch() {
            throw new Error("unused")
          },
        })
      supervisor.createRoot({ pid: parent.pid })
      supervisor.reserveAdmittedSpawn(parent.pid, request, {
        processIdentity: state.processIdentity,
        pid,
        outcome: state.signals.outcome,
        observation: childTransport,
      })
      claimOutcome(state.signals.outcome, { kind: "exited", code: 0 })
      controlStore(state.confirmed, 0, 1)
      confirmWorkerProcessJob(childTransport)
      const service = adapter === "worker" ? parent : supervisor
      const memory = new WebAssembly.Memory({ initial: 1 })
      const abi = new ProcessABI({
        processIdentity: workerProcessState(transport).processIdentity,
        memory,
        descriptors,
        fs: new MemFS(),
        pid: parent.pid,
        signals: parent.signals,
        service,
      })
      const view = new DataView(memory.buffer)
      view.setUint32(0, 6, true)
      view.setUint32(4, pid, true)
      const original = Atomics.load
      let raced = false
      Atomics.load = ((array: BigInt64Array, index: number) => {
        if (
          !raced &&
          array.buffer === state.signals.outcome.buffer &&
          array.byteOffset === state.signals.outcome.byteOffset
        ) {
          raced = true
          expect(parent.wait(parent.pid, pid)).toEqual({ kind: "exited", code: 0, status: 0 })
        }
        return original(array, index)
      }) as typeof Atomics.load
      try {
        expect(
          operation === "query" ? abi.imports.start_status!(pid) : abi.imports.poll!(0, 1, 0, 64),
        ).toBe(-12)
      } finally {
        Atomics.load = original
      }
      try {
        expect(raced).toBe(true)
      } finally {
        // This fixture adopts shared state directly, so it owns the broker's reap notification.
        supervisor.get(pid)?.image.descriptors.dispose()
        table.remove(pid)
        supervisor.dispose()
        descriptors.dispose()
        owner.dispose()
      }
    })
