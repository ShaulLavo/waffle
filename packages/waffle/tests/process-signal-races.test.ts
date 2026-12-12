// Compare-exchange races in signal delivery. The process graph is bundled with a test-owned
// Atomics, so a test can run a competing write at the exact compare-exchange it races.
import { expect, test } from "bun:test"
import { PARK_LANE_BYTES } from "../core/control/park-lane.js"
import type { ProcessContext, SpawnRequest } from "../proc/index.js"
import { isolatedProcess } from "./fixtures/isolated-process.js"
import { emptyWasm } from "./interrupt-admitted-fixture.ts"
import { adoptDirectoryChild, isolatedRealm } from "./support/owned-supervisor.ts"

const isolated = await isolatedProcess()
const Atomics = isolated.atomics
const { controlLoad, controlStore, controlExchange, TaggedCells } =
  isolated.load<typeof import("../proc/control.js")>("control")
const {
  ExecutableRegistry,
  createWorkerProcessTransport,
  workerProcessState,
  ProcessIdentityAllocator,
  ProcessSupervisor,
  ProcessTable,
  Signal,
  SignalDisposition,
  createSignalState,
  setSignalDisposition,
  takeSignal,
} = isolated.load<typeof import("../proc/index.js")>("index")
const { reserveDirectoryProcess } =
  isolated.load<typeof import("../proc/directory.js")>("directory")
const { publishSignal } = isolated.load<typeof import("../proc/signals.js")>("signals")

const realm = isolatedRealm(isolated)
const module = new WebAssembly.Module(emptyWasm())
const request = (): SpawnRequest => ({
  executable: "fixture",
  argv: ["fixture"],
  env: {},
  cwd: "/",
  job: 0,
  fds: [],
})

type ControlCells = import("../proc/control.js").ControlCells
/** The shared array a compare-exchange on these cells runs against. */
const sharedWords = (cells: ControlCells) => (cells instanceof TaggedCells ? cells.cells : cells)

/**
 * A directory root whose children are admitted the way the page broker admits them: the
 * directory row is reserved first, then the supervisor adopts it with `adoptDirectoryChild`.
 * The process owner is outside this bundle, so the fixture reserves the row itself.
 */
function fixture() {
  const registry = new ExecutableRegistry()
  registry.register("fixture", { module, adapter: "preview1" })
  const contexts = new Map<number, ProcessContext>()
  const identities = new ProcessIdentityAllocator()
  const rootTransport = createWorkerProcessTransport({ identity: identities.buffer })
  const rootState = workerProcessState(rootTransport)
  const supervisor = new ProcessSupervisor({
    registry,
    table: new ProcessTable(identities),
    launch(context) {
      contexts.set(context.pid, context)
      return { terminate() {} }
    },
  })
  const root = supervisor.createRoot({
    pid: rootTransport.pid,
    job: rootState.job,
    observation: rootTransport,
    ...rootState.signals,
  })
  async function admitChild() {
    const pid = identities.pid()
    const transport = reserveDirectoryProcess(
      rootTransport,
      pid,
      root,
      rootState.job,
      root,
      rootState.jobSlot,
    )
    adoptDirectoryChild(supervisor, root, request(), transport, {}, realm)
    await supervisor.start(pid)
    return { pid, context: contexts.get(pid)! }
  }
  return { supervisor, root, admitChild }
}

for (const word of ["requestedSignal", "interrupt"] as const) {
  test(`SIGKILL winning a ${word} compare-exchange race cannot be overwritten`, async () => {
    const { supervisor, root, admitChild } = fixture()
    const { pid, context } = await admitChild()
    setSignalDisposition(context.signalState, Signal.SIGINT, SignalDisposition.HANDLE)
    const original = Atomics.compareExchange
    let raced = false
    Atomics.compareExchange = ((
      array: Int32Array,
      index: number,
      expected: number,
      replacement: number,
    ) => {
      if (!raced && array === sharedWords(context[word])) {
        raced = true
        controlStore(context.requestedSignal, 0, Signal.SIGKILL)
        controlStore(context.interrupt, 0, Signal.SIGKILL)
      }
      return original(array, index, expected, replacement)
    }) as typeof Atomics.compareExchange
    try {
      supervisor.kill(pid, Signal.SIGINT)
    } finally {
      Atomics.compareExchange = original
    }
    expect(raced).toBe(true)
    expect(supervisor.childExited(root, pid)).toBe(true)
    expect(controlLoad(context.requestedSignal, 0)).toBe(Signal.SIGKILL)
    expect(controlLoad(context.interrupt, 0)).toBe(Signal.SIGKILL)
  })
}

test("persistent SIGKILL wins when its pending interrupt was consumed before a stale publication", async () => {
  const { supervisor, root, admitChild } = fixture()
  const { pid, context } = await admitChild()
  const original = Atomics.compareExchange
  setSignalDisposition(context.signalState, Signal.SIGINT, SignalDisposition.HANDLE)
  let raced = false
  Atomics.compareExchange = ((
    array: Int32Array,
    index: number,
    expected: number,
    replacement: number,
  ) => {
    if (!raced && array === sharedWords(context.interrupt)) {
      raced = true
      controlStore(context.requestedSignal, 0, Signal.SIGKILL)
      controlStore(context.interrupt, 0, Signal.SIGKILL)
      controlExchange(context.interrupt, 0, 0)
    }
    return original(array, index, expected, replacement)
  }) as typeof Atomics.compareExchange
  try {
    supervisor.kill(pid, Signal.SIGINT)
  } finally {
    Atomics.compareExchange = original
  }
  expect(raced).toBe(true)
  expect(supervisor.wait(root, pid)).toEqual({
    kind: "signaled",
    code: Signal.SIGKILL,
    status: 128 + Signal.SIGKILL,
  })
  expect(controlLoad(context.requestedSignal, 0)).toBe(Signal.SIGKILL)
  expect(controlLoad(context.interrupt, 0)).toBe(Signal.SIGKILL)
})

for (const mode of [SignalDisposition.DEFAULT, SignalDisposition.IGNORE]) {
  test(`registration racing delivery classifies mode ${mode} without stale pending`, () => {
    const state = createSignalState()
    setSignalDisposition(state, Signal.SIGINT, SignalDisposition.HANDLE)
    const original = Atomics.compareExchange
    let raced = false
    Atomics.compareExchange = ((
      array: Int32Array,
      index: number,
      expected: number,
      replacement: number,
    ) => {
      if (!raced && array === state && index === Signal.SIGINT) {
        raced = true
        setSignalDisposition(state, Signal.SIGINT, mode)
      }
      return original(array, index, expected, replacement)
    }) as typeof Atomics.compareExchange
    try {
      expect(publishSignal(state, Signal.SIGINT)).toBe(
        mode === SignalDisposition.DEFAULT ? "default" : "ignore",
      )
    } finally {
      Atomics.compareExchange = original
    }
    expect(raced).toBe(true)
    expect(controlLoad(state, Signal.SIGINT)).toBe(mode)
    expect(takeSignal(state)).toBe(0)
  })
}

test("default restoration racing a new pending delivery consumes it exactly once", () => {
  const state = createSignalState()
  setSignalDisposition(state, Signal.SIGTERM, SignalDisposition.HANDLE)
  const original = Atomics.compareExchange
  let raced = false
  Atomics.compareExchange = ((
    array: Int32Array,
    index: number,
    expected: number,
    replacement: number,
  ) => {
    if (!raced && array === state && index === Signal.SIGTERM) {
      raced = true
      publishSignal(state, Signal.SIGTERM)
    }
    return original(array, index, expected, replacement)
  }) as typeof Atomics.compareExchange
  try {
    expect(setSignalDisposition(state, Signal.SIGTERM, SignalDisposition.DEFAULT)).toBe(true)
  } finally {
    Atomics.compareExchange = original
  }
  expect(raced).toBe(true)
  expect(controlLoad(state, Signal.SIGTERM)).toBe(SignalDisposition.DEFAULT)
  expect(setSignalDisposition(state, Signal.SIGTERM, SignalDisposition.DEFAULT)).toBe(false)
})

test("dequeue racing ignore cannot deliver a stale handled signal", () => {
  const state = createSignalState()
  setSignalDisposition(state, Signal.SIGINT, SignalDisposition.HANDLE)
  publishSignal(state, Signal.SIGINT)
  const original = Atomics.compareExchange
  let raced = false
  Atomics.compareExchange = ((
    array: Int32Array,
    index: number,
    expected: number,
    replacement: number,
  ) => {
    if (!raced && array === state && index === Signal.SIGINT) {
      raced = true
      setSignalDisposition(state, Signal.SIGINT, SignalDisposition.IGNORE)
    }
    return original(array, index, expected, replacement)
  }) as typeof Atomics.compareExchange
  try {
    expect(takeSignal(state)).toBe(0)
  } finally {
    Atomics.compareExchange = original
  }
  expect(raced).toBe(true)
  expect(controlLoad(state, Signal.SIGINT)).toBe(SignalDisposition.IGNORE)
})

const {
  fenceSignalClaims,
  changeSignalMask,
  resetImageSignalsWithStop,
  createLocalSignalTransport,
  signalPending,
  SignalAction,
  SignalMaskHow,
} = isolated.load<typeof import("../proc/signals.js")>("signals")

function execRace(tagged: boolean) {
  if (!tagged) {
    const transport = createLocalSignalTransport()
    return { transport, seal: () => fenceSignalClaims(transport.signalState) }
  }
  const { OwnerThreads } = isolated.load<typeof import("../proc/owner/threads.js")>("owner/threads")
  const handle = createWorkerProcessTransport({ capacity: 4 })
  const identities = new ProcessIdentityAllocator(handle.identity)
  const threads = new OwnerThreads({
    allocateTaskId: () => identities.pid(),
    jobStopped: () => false,
  })
  const generation = handle.generation
  const transport = workerProcessState(handle).signals
  threads.registerMain({
    key: 1,
    handle,
    generation,
    parkLane: new SharedArrayBuffer(PARK_LANE_BYTES),
  })
  const sibling = threads.bindThread(threads.reserveThread(handle, generation), {
    key: 2,
    parkLane: new SharedArrayBuffer(PARK_LANE_BYTES),
  })
  threads.grantPermit(sibling.key)
  return { transport, seal: () => threads.sealExec(handle, sibling.key, generation) }
}

function takeAcrossExec(state: ControlCells, seal: () => void): number {
  const compare = Atomics.compareExchange
  let sealed = false
  Atomics.compareExchange = ((array: Int32Array, index: number, expected: number, next: number) => {
    if (!sealed && array === sharedWords(state) && index === Signal.SIGUSR1) {
      sealed = true
      seal()
    }
    return compare(array, index, expected, next)
  }) as typeof Atomics.compareExchange
  try {
    const claimed = takeSignal(state)
    expect(sealed).toBe(true)
    return claimed
  } finally {
    Atomics.compareExchange = compare
  }
}

for (const tagged of [false, true]) {
  test(`exec fences a stale main claim but retains publications (tagged=${tagged})`, () => {
    const { transport, seal } = execRace(tagged)
    const { signalState: state, interrupt } = transport
    const usr = Signal.SIGUSR1
    const mask = 1n << BigInt(usr - 1)
    setSignalDisposition(state, usr, SignalDisposition.HANDLE)
    setSignalDisposition(state, Signal.SIGINT, SignalDisposition.IGNORE)
    expect(publishSignal(state, usr)).toBe(SignalAction.HANDLED)
    expect(takeAcrossExec(state, seal)).toBe(0)
    expect(signalPending(transport)).toBe(false)
    changeSignalMask(state, SignalMaskHow.BLOCK, mask)
    setSignalDisposition(state, Signal.SIGALRM, SignalDisposition.HANDLE)
    expect(publishSignal(state, Signal.SIGALRM)).toBe(SignalAction.HANDLED)
    expect(takeSignal(state)).toBe(0)
    expect(resetImageSignalsWithStop(state, interrupt).fatal).toBe(Signal.SIGALRM)
    expect(controlLoad(state, Signal.SIGINT)).toBe(SignalDisposition.IGNORE)
    expect(controlLoad(state, Signal.SIGTERM)).toBe(SignalDisposition.DEFAULT)
    setSignalDisposition(state, usr, SignalDisposition.HANDLE)
    expect(takeSignal(state)).toBe(0)
    changeSignalMask(state, SignalMaskHow.UNBLOCK, mask)
    expect(takeSignal(state)).toBe(usr)
    expect(takeSignal(state)).toBe(0)
  })
}
