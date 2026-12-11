import { afterEach, expect, spyOn, test } from "bun:test"
import { DescriptorTable } from "../core/descriptors"
import { TestVfs } from "./vfs-test-fs.js"
type ProcessSignalExit = import("../proc/abi").ProcessSignalExit

type ProcessError = import("../proc/types").ProcessError

import { isolatedProcess } from "./fixtures/isolated-process.js"
import { ownedSupervisor, type ProcessRealm } from "./support/owned-supervisor.js"

const isolated = await isolatedProcess()
// Directory signal cells belong to the isolated graph, so its control module reads them.
const { controlLoad, controlStore } = isolated.load<typeof import("../proc/control")>("control")
const { TaggedCells } =
  isolated.load<typeof import("../core/control/cells")>("../core/control/cells")
const Atomics = isolated.atomics
const { ProcessABI, ProcessSignalExit } = isolated.load<typeof import("../proc/abi")>("abi")
const { ExecutableRegistry } = isolated.load<typeof import("../proc/registry")>("registry")
const { ProcessSupervisor } = isolated.load<typeof import("../proc/supervisor")>("supervisor")
const { claimOutcome, readOutcome } = isolated.load<typeof import("../proc/outcome")>("outcome")
const { createSignalState, requestSignal, setSignalDisposition, SIGNAL_PENDING, takeSignal } =
  isolated.load<typeof import("../proc/signals")>("signals")
const { checkedSignal, ProcessError } = isolated.load<typeof import("../proc/types")>("types")
const { createWorkerProcessTransport, WorkerProcessClient, workerProcessState } =
  isolated.load<typeof import("../proc/worker-client")>("worker-client")
const { ProcessTable } = isolated.load<typeof import("../proc/table")>("table")
const { ProcessIdentityAllocator } = isolated.load<typeof import("../proc/identity")>("identity")
const { WorkerProcessBroker } =
  isolated.load<typeof import("../proc/worker-broker")>("worker-broker")
const { publishHostSpawn } =
  isolated.load<typeof import("../proc/owner/host-spawn")>("owner/host-spawn")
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
const emptyModule = new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]))
const childRequest = { executable: "fixture", argv: [], env: {}, cwd: "/", job: 0, fds: [] }

/**
 * A root and its ABI. With `children`, the root is a directory root whose children spawn through
 * the process owner; its signal cells are then tagged directory cells.
 */
function fixture(
  wait?: (
    milliseconds: number,
    word: import("../proc/control.js").ControlCells,
    expected: number,
  ) => void,
  options: { readonly children?: true } = {},
) {
  const owned = options.children ? ownerRoot() : undefined
  const supervisor =
    owned?.supervisor ??
    new ProcessSupervisor({
      registry: new ExecutableRegistry(),
      launch() {
        throw new Error("not launched")
      },
    })
  const pid = owned?.root ?? supervisor.createRoot(),
    record = supervisor.get(pid)!
  /** A child in the root's job, spawned through the owner and admitted by the page. */
  const spawn = () => {
    if (!owned) throw new Error("fixture has no process owner")
    return owned.spawn(childRequest)
  }
  const memory = new WebAssembly.Memory({ initial: 1 })
  const abi = new ProcessABI({
    processIdentity: record.processIdentity,
    memory,
    descriptors: record.image.descriptors,
    fs: testFilesystem(),
    pid,
    service: supervisor,
    signals: record,
    wait,
  })
  const dispose = () => (owned ? owned.dispose() : supervisor.dispose())
  return { supervisor, pid, record, abi, memory, spawn, dispose }
}
function taggedCells(cells: import("../proc/control.js").ControlCells): BigInt64Array {
  if (!(cells instanceof TaggedCells)) throw new Error("expected a directory root's tagged cells")
  return cells.cells
}
function ownerRoot() {
  const registry = new ExecutableRegistry()
  registry.register("fixture", { module: emptyModule, adapter: "fixture" })
  // Children stay running until a test exits them.
  return ownedSupervisor({ registry, launch: () => ({ terminate() {} }) }, 64, realm)
}
const ignored = [17, 18, 23, 28]
const fatal = Array.from({ length: 64 }, (_, index) => index + 1).filter(
  (signal) => !ignored.includes(signal) && ![19, 20, 21, 22, 32, 33].includes(signal),
)

for (const signal of ignored)
  test(`Linux default-ignore signal ${signal} stays alive, handles explicitly, and resets pending delivery safely`, () => {
    const f = fixture()
    try {
      f.supervisor.kill(f.pid, signal)
      expect(f.record.result).toBeNull()
      expect(readOutcome(f.record.outcome)).toBeNull()
      expect(controlLoad(f.record.interrupt, 0)).toBe(0)
      expect(f.abi.imports.default_signal!(signal)).toBe(0)
      expect(f.abi.imports.signal!(signal, 2)).toBe(0)
      f.supervisor.kill(f.pid, signal)
      expect(f.abi.imports.interrupted!()).toBe(signal)
      f.supervisor.kill(f.pid, signal)
      expect(controlLoad(f.record.signalState, signal) & SIGNAL_PENDING).toBe(SIGNAL_PENDING)
      expect(f.abi.imports.signal!(signal, 0)).toBe(0)
      expect(f.abi.imports.interrupted!()).toBe(0)
      expect(readOutcome(f.record.outcome)).toBeNull()
      f.supervisor.defaultSignal(f.pid, signal)
      expect(f.record.result).toBeNull()
    } finally {
      f.dispose()
    }
  })

for (const signal of fatal)
  test(`Linux signal ${signal} defaults to a typed terminal outcome`, () => {
    const f = fixture()
    try {
      f.supervisor.kill(f.pid, signal)
      expect(f.record.result).toMatchObject({
        kind: "signaled",
        code: signal,
        status: 128 + signal,
      })
    } finally {
      f.dispose()
    }
  })

for (const signal of [1, 10, 12, 34, 64])
  test(`catchable signal ${signal} honors ignore, handler and pending-to-default`, () => {
    const f = fixture()
    try {
      expect(f.abi.imports.signal!(signal, 1)).toBe(0)
      f.supervisor.kill(f.pid, signal)
      expect(readOutcome(f.record.outcome)).toBeNull()
      expect(f.abi.imports.signal!(signal, 2)).toBe(0)
      f.supervisor.kill(f.pid, signal)
      expect(f.abi.imports.interrupted!()).toBe(signal)
      f.supervisor.kill(f.pid, signal)
      expect(() => f.abi.imports.signal!(signal, 0)).toThrow(ProcessSignalExit)
      expect(f.record.result).toMatchObject({ kind: "signaled", code: signal })
    } finally {
      f.dispose()
    }
  })

for (const [signal, errno] of [
  [0, 28],
  [32, 28],
  [33, 28],
  [65, 28],
  [1.5, 28],
]) {
  test(`signal ${signal} validates consistently across supervisor, shared delivery, ABI and worker`, () => {
    const f = fixture(),
      descriptors = new DescriptorTable()
    const client = new WorkerProcessClient({
      transport: createWorkerProcessTransport(),
      descriptors,
      codec: {
        export() {
          throw new Error("unused")
        },
        import() {
          throw new Error("unused")
        },
        discard() {},
      },
      postMessage() {},
    })
    const fails = (operation: () => unknown) => {
      try {
        operation()
        throw new Error("accepted invalid signal")
      } catch (error) {
        expect(error).toBeInstanceOf(ProcessError)
        expect((error as ProcessError).errno).toBe(errno!)
      }
    }
    try {
      fails(() => checkedSignal(signal!))
      fails(() => requestSignal(f.record, signal!))
      if (signal === 0) {
        f.supervisor.kill(f.pid, 0)
        client.kill(client.pid, 0)
        expect(f.abi.imports.kill!(f.pid, 0)).toBe(0)
      } else {
        fails(() => f.supervisor.kill(f.pid, signal!))
        fails(() => client.kill(client.pid, signal!))
        expect(f.abi.imports.kill!(f.pid, signal!)).toBe(-errno!)
      }
      fails(() => f.supervisor.defaultSignal(f.pid, signal!))
      fails(() => client.defaultSignal(client.pid, signal!))
      expect(f.abi.imports.default_signal!(signal!)).toBe(-errno!)
      for (const mode of [0, 1, 2, 3])
        expect(f.abi.imports.signal!(signal!, mode)).toBe(signal === 0 && mode === 0 ? 0 : -errno!)
      expect(readOutcome(f.record.outcome)).toBeNull()
    } finally {
      descriptors.dispose()
      f.dispose()
    }
  })
}

function assertDefaultSignalUnsupported(
  client: { readonly pid: number; defaultSignal(pid: number, signal: number): void },
  stop: number,
): void {
  try {
    client.defaultSignal(client.pid, stop)
    throw new Error("expected ENOTSUP")
  } catch (error) {
    expect(error).toBeInstanceOf(ProcessError)
    expect((error as ProcessError).errno).toBe(58)
  }
}

test("stop signals 19..22 validate as Linux signals, SIGSTOP rejects disposition changes, and ownerless default_signal returns ENOTSUP", () => {
  const f = fixture(),
    descriptors = new DescriptorTable()
  const client = new WorkerProcessClient({
    transport: createWorkerProcessTransport(),
    descriptors,
    codec: {
      export() {
        throw new Error("unused")
      },
      import() {
        throw new Error("unused")
      },
      discard() {},
    },
    postMessage() {},
  })
  try {
    for (const stop of [19, 20, 21, 22]) {
      expect(checkedSignal(stop)).toBe(stop)
      expect(f.abi.imports.default_signal!(stop)).toBe(-58)
      assertDefaultSignalUnsupported(client, stop)
    }
    // SIGSTOP cannot be ignored or handled, but querying its disposition returns 0 (default).
    expect(f.abi.imports.signal!(19, 5)).toBe(0)
    expect(f.abi.imports.signal!(19, 1)).toBe(-28)
    expect(f.abi.imports.signal!(19, 2)).toBe(-28)
    // SIGTSTP, SIGTTIN, and SIGTTOU accept ignore/handle/default dispositions.
    for (const stop of [20, 21, 22]) {
      expect(f.abi.imports.signal!(stop, 1)).toBe(0)
      expect(f.abi.imports.signal!(stop, 5)).toBe(1)
      expect(f.abi.imports.signal!(stop, 2)).toBe(0)
      expect(f.abi.imports.signal!(stop, 5)).toBe(2)
      expect(f.abi.imports.signal!(stop, 0)).toBe(0)
    }
    expect(readOutcome(f.record.outcome)).toBeNull()
  } finally {
    descriptors.dispose()
    f.dispose()
  }
})

test("default-ignore disposition reset discards pending without claiming a fatal action", () => {
  const state = createSignalState()
  setSignalDisposition(state, 18, 2)
  // A handler's delivery has already been published before its removal.
  controlStore(state, 18, controlLoad(state, 18) | SIGNAL_PENDING)
  expect(setSignalDisposition(state, 18, 0)).toBe(false)
  expect(takeSignal(state)).toBe(0)
})

test("worker default-ignore actions do not publish exit or revoke, but KILL still wins", () => {
  const descriptors = new DescriptorTable(),
    messages: unknown[] = []
  let revocations = 0
  const client = new WorkerProcessClient({
    transport: createWorkerProcessTransport(),
    descriptors,
    codec: {
      export() {
        throw new Error("unused")
      },
      import() {
        throw new Error("unused")
      },
      discard() {},
    },
    postMessage(message) {
      messages.push(message)
    },
    revokeProcess() {
      revocations++
    },
  })
  try {
    for (const signal of ignored) client.defaultSignal(client.pid, signal)
    expect(messages).toEqual([])
    expect(revocations).toBe(0)
    expect(readOutcome(client.signals.outcome)).toBeNull()
    requestSignal(client.signals, 9)
    client.defaultSignal(client.pid, 18)
    expect(readOutcome(client.signals.outcome)).toMatchObject({ kind: "signaled", code: 9 })
    expect(revocations).toBe(1)
  } finally {
    descriptors.dispose()
  }
})

test("ABI default-ignore action cannot discard an already selected KILL", () => {
  const f = fixture()
  try {
    requestSignal(f.record, 9)
    let thrown: unknown
    try {
      f.abi.imports.default_signal!(18)
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(ProcessSignalExit)
    expect((thrown as ProcessSignalExit).signal).toBe(9)
    expect(f.record.result).toMatchObject({ kind: "signaled", code: 9 })
  } finally {
    f.dispose()
  }
})

test("ABI default action reports a KILL selected during service confirmation", () => {
  const f = fixture(),
    applyDefault = f.supervisor.defaultSignal.bind(f.supervisor)
  f.supervisor.defaultSignal = (pid, signal) => {
    requestSignal(f.record, 9)
    applyDefault(pid, signal)
  }
  try {
    let thrown: unknown
    try {
      f.abi.imports.default_signal!(15)
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(ProcessSignalExit)
    expect((thrown as ProcessSignalExit).signal).toBe(9)
    expect(f.record.result).toMatchObject({ kind: "signaled", code: 9 })
  } finally {
    f.dispose()
  }
})

for (const signal of [17, 18, 23, 28])
  test(`resetting pending default-ignore signal ${signal} removes stale poll/job-wait hints`, async () => {
    let child = 0,
      waits = 0
    const f = fixture(
      () => {
        waits++
        f.supervisor.exit(child, 0)
      },
      { children: true },
    )
    try {
      child = await f.spawn()
      f.abi.imports.signal!(signal, 2)
      f.supervisor.kill(f.pid, signal)
      f.abi.imports.signal!(signal, 0)
      expect(controlLoad(f.record.interrupt, 0)).toBe(0)
      expect(f.abi.imports.poll!(0, 0, 0, 64)).toBe(0)
      expect(f.abi.imports.wait_job!(f.supervisor.jobOf(child), 0, 64)).toBe(0)
      expect(waits).toBe(1)
    } finally {
      f.dispose()
    }
  })

for (const winner of [
  { kind: "exited", code: 0 },
  { kind: "exited", code: 23 },
  { kind: "start-failed", code: 13 },
] as const)
  test(`ABI explicit default preserves existing ${winner.kind} ${winner.code}`, async () => {
    const { WasiExit } = await import("../core")
    const { waitStatus } = await import("../proc/outcome")
    const f = fixture()
    try {
      const selected = claimOutcome(f.record.outcome, winner)
      let thrown: unknown
      try {
        f.abi.imports.default_signal!(15)
      } catch (error) {
        thrown = error
      }
      expect(thrown).toBeInstanceOf(WasiExit)
      expect((thrown as InstanceType<typeof WasiExit>).code).toBe(waitStatus(selected))
    } finally {
      f.dispose()
    }
  })

test("discarding a pending ignored default rearms another handled signal", () => {
  const f = fixture()
  try {
    f.abi.imports.signal!(10, 2)
    f.abi.imports.signal!(17, 2)
    f.supervisor.kill(f.pid, 10)
    f.supervisor.kill(f.pid, 17)
    expect(controlLoad(f.record.interrupt, 0)).toBe(17)
    f.abi.imports.signal!(17, 0)
    expect(controlLoad(f.record.interrupt, 0)).toBe(10)
    expect(f.abi.imports.interrupted!()).toBe(10)
    expect(f.abi.imports.interrupted!()).toBe(0)
  } finally {
    f.dispose()
  }
})

test("discarding a pending ignored default cannot clear a racing KILL wake", () => {
  const f = fixture(),
    compareExchange = Atomics.compareExchange
  let raced = false
  const hook = spyOn(Atomics, "compareExchange").mockImplementation(((
    word: Int32Array,
    index: number,
    expected: number,
    replacement: number,
  ) => {
    if (!raced && word === f.record.interrupt && expected === 17 && replacement === 0) {
      raced = true
      requestSignal(f.record, 9)
    }
    return compareExchange(word, index, expected, replacement)
  }) as typeof Atomics.compareExchange)
  try {
    f.abi.imports.signal!(17, 2)
    f.supervisor.kill(f.pid, 17)
    f.abi.imports.signal!(17, 0)
    expect(raced).toBe(true)
    expect(controlLoad(f.record.interrupt, 0)).toBe(9)
    expect(readOutcome(f.record.outcome)).toMatchObject({ kind: "signaled", code: 9 })
  } finally {
    hook.mockRestore()
    f.dispose()
  }
})

for (const reset of ["default", "reregister", "consume"] as const)
  test(`disposition ${reset} before a delayed publisher wake cannot interrupt a blocking wait`, async () => {
    let child = 0,
      waits = 0
    const f = fixture(
        () => {
          waits++
          f.supervisor.exit(child, 0)
        },
        { children: true },
      ),
      compareExchange = Atomics.compareExchange
    let changed = false
    // The directory root's signal cells are tagged: `Atomics` sees their backing words, and the
    // low half of each tagged value is the cell's value.
    const signalCells = taggedCells(f.record.signalState)
    const hook = spyOn(Atomics, "compareExchange").mockImplementation(((
      word: BigInt64Array,
      index: number,
      expected: bigint,
      replacement: bigint,
    ) => {
      const previous = compareExchange(word, index, expected, replacement)
      if (
        !changed &&
        word === signalCells &&
        index === 17 &&
        Number(BigInt.asIntN(32, replacement)) === (2 | SIGNAL_PENDING) &&
        previous === expected
      ) {
        changed = true
        if (reset === "consume") expect(f.abi.imports.interrupted!()).toBe(17)
        else {
          expect(f.abi.imports.signal!(17, 0)).toBe(0)
          if (reset === "reregister") expect(f.abi.imports.signal!(17, 2)).toBe(0)
        }
      }
      return previous
    }) as typeof Atomics.compareExchange)
    try {
      f.abi.imports.signal!(17, 2)
      requestSignal(f.record, 17)
      expect(changed).toBe(true)
      expect(controlLoad(f.record.interrupt, 0)).toBe(0)
      child = await f.spawn()
      expect(f.abi.imports.wait_job!(f.supervisor.jobOf(child), 0, 64)).toBe(0)
      expect(waits).toBe(1)
      expect(f.abi.imports.interrupted!()).toBe(0)
    } finally {
      hook.mockRestore()
      f.dispose()
    }
  })

for (const race of ["reregister", "kill", "terminal"] as const)
  test(`delayed discarded wake preserves racing ${race} publication`, () => {
    const f = fixture(),
      compareExchange = Atomics.compareExchange
    const signal = race === "terminal" ? 1 : 17
    let reset = false,
      ready = false,
      raced = false
    const hook = spyOn(Atomics, "compareExchange").mockImplementation(((
      word: Int32Array,
      index: number,
      expected: number,
      replacement: number,
    ) => {
      if (
        ready &&
        !raced &&
        word === f.record.interrupt &&
        expected === signal &&
        replacement === 0
      ) {
        raced = true
        if (race === "reregister") {
          f.abi.imports.signal!(signal, 2)
          requestSignal(f.record, signal)
        } else if (race === "kill") requestSignal(f.record, 9)
        else {
          f.abi.imports.signal!(signal, 0)
          requestSignal(f.record, signal)
        }
      }
      const previous = compareExchange(word, index, expected, replacement)
      if (
        !reset &&
        word === f.record.signalState &&
        index === signal &&
        replacement === (2 | SIGNAL_PENDING) &&
        previous === expected
      ) {
        reset = true
        f.abi.imports.signal!(signal, race === "terminal" ? 1 : 0)
        ready = true
      }
      return previous
    }) as typeof Atomics.compareExchange)
    try {
      f.abi.imports.signal!(signal, 2)
      requestSignal(f.record, signal)
      expect(raced).toBe(true)
      expect(controlLoad(f.record.interrupt, 0)).toBe(race === "kill" ? 9 : signal)
      if (race === "reregister") {
        expect(f.abi.imports.interrupted!()).toBe(signal)
        expect(readOutcome(f.record.outcome)).toBeNull()
      } else
        expect(readOutcome(f.record.outcome)).toMatchObject({
          kind: "signaled",
          code: race === "kill" ? 9 : signal,
        })
    } finally {
      hook.mockRestore()
      f.dispose()
    }
  })

test("a delayed rearm scan can leave an advisory hint but cannot interrupt job wait or poll", async () => {
  let child = 0,
    waits = 0
  const f = fixture(
      (_milliseconds, word, expected) => {
        expect(word).toBe(f.record.interrupt)
        expect(expected).toBe(10) // Waiting on zero would spin forever on this stale hint.
        waits++
        f.supervisor.exit(child, 0)
      },
      { children: true },
    ),
    compareExchange = Atomics.compareExchange
  let raced = false,
    armed = false
  // The directory root's interrupt cells are tagged, as in the disposition tests above.
  const interruptCells = taggedCells(f.record.interrupt)
  const hook = spyOn(Atomics, "compareExchange").mockImplementation(((
    word: BigInt64Array,
    index: number,
    expected: bigint,
    replacement: bigint,
  ) => {
    if (
      armed &&
      !raced &&
      word === interruptCells &&
      Number(BigInt.asIntN(32, expected)) === 0 &&
      Number(BigInt.asIntN(32, replacement)) === 10
    ) {
      raced = true
      f.abi.imports.signal!(10, 1)
    }
    return compareExchange(word, index, expected, replacement)
  }) as typeof Atomics.compareExchange)
  try {
    f.abi.imports.signal!(10, 2)
    f.abi.imports.signal!(17, 2)
    requestSignal(f.record, 10)
    requestSignal(f.record, 17)
    armed = true
    f.abi.imports.signal!(17, 0)
    expect(raced).toBe(true)
    expect(controlLoad(f.record.interrupt, 0)).toBe(10)
    child = await f.spawn()
    expect(f.abi.imports.wait_job!(f.supervisor.jobOf(child), 0, 64)).toBe(0)
    expect(waits).toBe(1)
    child = await f.spawn()
    const subscription = new DataView(f.memory.buffer)
    subscription.setUint32(0, 4, true)
    subscription.setUint32(4, f.supervisor.jobOf(child), true)
    expect(f.abi.imports.poll!(0, 1, -1, 64)).toBe(1)
    expect(waits).toBe(2)
    expect(f.abi.imports.interrupted!()).toBe(0)
  } finally {
    hook.mockRestore()
    f.dispose()
  }
})

const testFilesystems: TestVfs[] = []
function testFilesystem(): TestVfs {
  const fs = new TestVfs()
  testFilesystems.push(fs)
  return fs
}
afterEach(() => {
  for (const fs of testFilesystems.splice(0)) fs.close()
})
