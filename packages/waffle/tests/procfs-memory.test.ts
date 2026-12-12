import { afterEach, expect, test } from "bun:test"
import { controlLoad, controlStore, packedControl } from "../core/control/cells.js"
import { captureProcRow, procRowCurrent } from "../proc/directory/procfs-rows.js"
import { directoryState, returnDirectoryProcess } from "../proc/directory/state.js"
import {
  commitMemoryImage,
  memoryPublisher,
  readMemoryPages,
} from "../proc/directory/memory-pages.js"
import { directoryRow, PROCESS_MEMORY_PAGES } from "../proc/directory/admission.js"
import {
  activateDirectoryTerminalCredit,
  publishReservedDirectoryRow,
  reserveDirectoryForkRow,
  reserveDirectoryTerminalCredit,
  RowPublishKind,
} from "../proc/directory.js"
import { createWorkerMemorySampler } from "../browser/worker/memory.js"
import { sampledHostImportsGuest } from "./fixtures/memory-observation-guest.js"
import { claimArbiterExecing, MAIN_THREAD_ID } from "../proc/directory/arbiter.js"
import { serveExecCommit } from "../proc/owner/signals.js"
import { procRows } from "./fixtures/proc-rows.js"
import { makeS2a2OwnerEnv } from "./fixtures/s2a2-harness.js"
import { kernelText, mapProcRows, procfsKernelHost } from "./helpers/procfs-kernel.js"
import { ROOT_CALLER } from "../vfs/types.js"

const cleanup: (() => unknown)[] = []
afterEach(async () => {
  for (const step of cleanup.splice(0).toReversed()) await step()
})

test("linear pages reach stat and statm without wrapping a 4 GiB memory", async () => {
  const { call, table } = await procfsKernelHost(cleanup)
  const pid = 1
  table.createProcess({ context: pid, caller: { ...ROOT_CALLER, contextKey: pid } })
  const rows = await mapProcRows(call, pid)
  const text = kernelText(call)
  const before = captureProcRow(rows.directory, pid)!
  const publish = memoryPublisher({ ...rows.root, generation: 1 })!
  publish(65536)
  expect(procRowCurrent(rows.directory, before)).toBe(false)
  expect(await text("/proc/1/statm")).toBe("65536 65536 0 0 0 0 0\n")
  const stat = await text("/proc/1/stat")
  expect(
    stat
      .slice(stat.lastIndexOf(")") + 2)
      .split(" ")
      .slice(20, 22),
  ).toEqual(["4294967296", "65536"])
  rows.exit(rows.root)
  publish(65536)
  expect(await text("/proc/1/statm")).toBe("0 0 0 0 0 0 0\n")
})

test("late writes and captures from a reaped image cannot follow its reused slot", () => {
  const rows = procRows(1, 1, 2)
  const child = rows.add(2, 2)
  const old = memoryPublisher({ ...child, generation: 1 })!
  old(7)
  const before = captureProcRow(rows.directory, 2)!
  rows.exit(child)
  rows.reap(child)
  returnDirectoryProcess(child)
  const next = rows.add(3, 3)
  expect(next.slot).toBe(child.slot)
  expect(procRowCurrent(rows.directory, before)).toBe(false)
  old(12)
  memoryPublisher({ ...child, generation: 1 })?.(16)
  expect(captureProcRow(rows.directory, 3)?.memoryPages).toBe(0)
})

test("failed exec preserves growth, committed exec rejects old and late publishers", () => {
  const { root, image } = makeS2a2OwnerEnv()
  const size = () => captureProcRow(root.directory, root.pid)?.memoryPages
  const before = memoryPublisher(root)!
  const state = directoryState(root)
  const admission = state.imageAdmission
  before(1)
  controlStore(admission, 0, -1)
  before(2)
  controlStore(admission, 0, 1)
  expect(size()).toBe(2)
  before(3)
  expect(size()).toBe(3)
  expect(claimArbiterExecing(state.signals.arbiter, MAIN_THREAD_ID)).toBe(true)
  controlStore(admission, 0, -1)
  expect(serveExecCommit(image.root, root.slot, root.pid, 1, 12, false).ok).toBe(true)
  expect(controlLoad(admission, 0)).toBe(2)
  expect(captureProcRow(root.directory, root.pid)).toMatchObject({ context: 12, memoryPages: 0 })
  before(4)
  memoryPublisher(root)?.(5)
  expect(size()).toBe(0)
  const successor = { ...root, generation: 2 }
  const second = memoryPublisher(successor)!
  second(2)
  memoryPublisher(successor)!(7)
  second(3)
  before(10)
  commitMemoryImage(root, 1)
  expect(size()).toBe(7)
})

test("a stale observation in finally preserves the import exception", () => {
  const { root } = makeS2a2OwnerEnv()
  const memory = new WebAssembly.Memory({ initial: 1 })
  const sampler = createWorkerMemorySampler(new SharedArrayBuffer(8), memoryPublisher(root))
  sampler.bind(memory)
  const original = new Error("the original failure")
  const imports = sampler.imports(sampledHostImportsGuest(), {
    fixture: {
      grow: () => 0,
      fail() {
        commitMemoryImage(root, 1)
        memory.grow(1)
        throw original
      },
    },
  })
  const fail = imports.fixture!.fail
  if (typeof fail !== "function") throw new Error("missing sampled import")
  expect(fail).toThrow(original)
  expect(captureProcRow(root.directory, root.pid)?.memoryPages).toBe(0)
})

test("a fork-exec row starts at generation one and a typed thread never publishes", () => {
  const rows = procRows(1, 1)
  const thread = rows.thread(rows.root, 2)
  expect(memoryPublisher({ ...thread, generation: 1 })).toBeUndefined()
  expect(Atomics.load(directoryRow(rows.directory, thread.slot), PROCESS_MEMORY_PAGES)).toBe(
    packedControl(2, 0),
  )
  reserveDirectoryTerminalCredit(rows.directory)
  const { slot } = reserveDirectoryForkRow(rows.directory, 3)
  activateDirectoryTerminalCredit(rows.directory)
  publishReservedDirectoryRow(
    rows.root,
    slot,
    3,
    {
      kind: RowPublishKind.EXEC,
      initializeSignals: () => ({ fatal: 0, stop: 0 }),
    },
    { contextKey: 11, armWitness: false },
  )
  memoryPublisher({ directory: rows.directory, slot, pid: 3, generation: 1 })!(6)
  expect(captureProcRow(rows.directory, 3)).toMatchObject({ context: 11, memoryPages: 6 })
})

test("the last image field accepts all 65,536 pages and exhausts without wrap", () => {
  const rows = procRows(1, 1)
  const raw = directoryRow(rows.directory, rows.root.slot)
  const size = () => captureProcRow(rows.directory, 1)?.memoryPages
  expect(size()).toBe(0)
  expect(readMemoryPages(packedControl(2, 4), 1)).toBeUndefined()
  expect(readMemoryPages(packedControl(1, 65537), 1)).toBeUndefined()
  const first = memoryPublisher({ ...rows.root, generation: 1 })!
  const last = 32767
  Atomics.store(raw, PROCESS_MEMORY_PAGES, packedControl(1, (last - 1) * 131072))
  const active = memoryPublisher({ ...rows.root, generation: last })!
  active(65536)
  expect(size()).toBe(65536)
  commitMemoryImage(rows.root, last)
  first(15)
  active(22)
  expect(size()).toBe(0)
  expect(memoryPublisher({ ...rows.root, generation: last + 1 })).toBeUndefined()
  expect(memoryPublisher({ ...rows.root, generation: last + 2 })).toBeUndefined()
})
