import { afterEach, expect, spyOn, test } from "bun:test"
import { BrowserProcessBroker } from "../browser/process-broker.js"
import {
  KernelMappedPipes,
  MappedDirectories,
} from "../browser/process-broker/mapped-directories.js"
import { RIGHT_FD_READ, RIGHT_FD_WRITE } from "../core/rights.js"
import { KERNEL_FIFO_HOLDER_PID } from "../proc/identity.js"
import { PipePublicationRegistry, type PipeSharedHandle } from "../proc/pipes.js"
import { createRuntime, type Runtime } from "../runtime.js"
import { compileWat } from "./fixtures/stop-runtime.js"
import { inProcessOwner } from "./owner-page-helpers.js"

// An owner fault while two roots hold one FIFO pipe through the real fs kernel. Root C makes the
// FIFO and root F opens it. The fault tears the process layer down, the ends close with it, and the
// kernel lets the pipe go: C's directory charge is refunded once, and the page reports only the
// fault, with no `PipeRingFault` and no leaked ring. If C retired first, its holder row is collected
// once, when the kernel lets go. If C is still adopted, the fault's enrollment sweep leaves the row,
// which the kernel's ends still reserve under.

const HANG_CAP_MS = 10_000
const TIMEOUT = 30_000
const cleanup: (() => Promise<void> | void)[] = []
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step()
})

const encoder = new TextEncoder()
/** The preopened `/` every spawned guest starts with. */
const ROOT_FD = 3
const FIFO_MODE = 0o644
const FIFO = "held-fifo"
const RDWR = RIGHT_FD_READ | RIGHT_FD_WRITE

function watBytes(text: string): string {
  return Array.from(encoder.encode(text), (byte) => "\\" + byte.toString(16).padStart(2, "0")).join(
    "",
  )
}

const imports = `
  (import "wasi_snapshot_preview1" "fd_write" (func $fd_write (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_read" (func $fd_read (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "path_open" (func $path_open (param i32 i32 i32 i32 i32 i64 i64 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "proc_exit" (func $proc_exit (param i32)))`

/** Opens the FIFO read-write into the fd cell at 300, or exits with the errno. */
const openFifo = `
  (local.set $rc (call $path_open (i32.const ${ROOT_FD}) (i32.const 0) (i32.const 200) (i32.const ${FIFO.length})
    (i32.const 0) (i64.const ${RDWR}) (i64.const 0) (i32.const 0) (i32.const 300)))
  (if (local.get $rc) (then (call $proc_exit (local.get $rc))))`

/** `text` at 100 on stdout. */
const emit = (text: string) => `
  (i32.store (i32.const 56) (i32.const 100))
  (i32.store (i32.const 60) (i32.const ${text.length}))
  (drop (call $fd_write (i32.const 1) (i32.const 56) (i32.const 1) (i32.const 64)))`

/**
 * Root C: makes the FIFO, opens it read-write, and waits for one byte. `exits`: it then exits;
 * otherwise it keeps its end open.
 */
const creatorWat = (exits: boolean) => `
  (module
    ${imports}
    (import "runtime_fs" "path_mkfifo" (func $mkfifo (param i32 i32 i32 i32) (result i32)))
    (memory (export "memory") 1)
    (data (i32.const 100) "open\\0a")
    (data (i32.const 200) "${watBytes(FIFO)}")
    (func (export "_start")
      (local $rc i32)
      (local.set $rc (call $mkfifo (i32.const ${ROOT_FD}) (i32.const 200) (i32.const ${FIFO.length}) (i32.const ${FIFO_MODE})))
      (if (local.get $rc) (then (call $proc_exit (local.get $rc))))
      ${openFifo}
      ${emit("open\n")}
      (i32.store (i32.const 40) (i32.const 400))
      (i32.store (i32.const 44) (i32.const 1))
      (local.set $rc (call $fd_read (i32.load (i32.const 300)) (i32.const 40) (i32.const 1) (i32.const 48)))
      ${exits ? "(call $proc_exit (local.get $rc))" : "(loop $hold (br $hold))"}))`

/** Root F: opens the FIFO read-write, writes the creator's byte, and keeps its end open. */
const foreignWat = `
  (module
    ${imports}
    (memory (export "memory") 1)
    (data (i32.const 100) "wrote\\0a")
    (data (i32.const 200) "${watBytes(FIFO)}")
    (func (export "_start")
      (local $rc i32)
      ${openFifo}
      (i32.store (i32.const 0) (i32.const 100))
      (i32.store (i32.const 4) (i32.const 1))
      (local.set $rc (call $fd_write (i32.load (i32.const 300)) (i32.const 0) (i32.const 1) (i32.const 8)))
      (if (local.get $rc) (then (call $proc_exit (local.get $rc))))
      ${emit("wrote\n")}
      (loop $hold (br $hold))))`

async function install(runtime: Runtime, path: string, wat: string): Promise<void> {
  const bytes = await compileWat(`${path.slice(path.lastIndexOf("/") + 1)}.wat`, wat)
  await runtime.filesystem.writeFile(path, bytes, { mode: 0o755 })
  runtime.registerProgram(path, { adapter: "preview1", source: bytes })
}

/** A runtime on the real fs kernel with an owner the test can fail, and the page's reports. */
function faultableRuntime() {
  const owner = inProcessOwner()
  const reports: unknown[] = []
  const runtime = createRuntime({
    filesystem: { storage: "memory" },
    workers: {
      fs: new URL("../browser/fs-worker.ts", import.meta.url),
      processOwner: owner.source,
    },
    processHost: (options) => {
      const report = options.onError
      return new BrowserProcessBroker({
        ...options,
        onError(error) {
          reports.push(error)
          report?.(error)
        },
      })
    },
  })
  runtime.registerAdapter("preview1", (context, service) =>
    service.launchWorker(context, {
      worker: new URL("../browser/preview1-worker.ts", import.meta.url).href,
      request: {
        module: context.module,
        args: context.request.argv,
        env: context.request.env,
        interruptible: context.interruptible,
      },
    }),
  )
  cleanup.push(() => runtime.dispose())
  return { runtime, owner, reports }
}

function spawnCollecting(runtime: Runtime, path: string) {
  let output = ""
  const decoder = new TextDecoder()
  const handle = runtime.spawn(path, [], {
    stdout: {
      onChunk: (chunk) => {
        output += decoder.decode(chunk)
      },
    },
  })
  return { handle, output: () => output }
}

/** The page reported the owner fault and nothing else: no `PipeRingFault`, no leaked ring. */
function faultsOnly(reports: readonly unknown[]): boolean {
  return (
    reports.length > 0 && reports.every((error) => (error as Error).name === "ProcessOwnerFault")
  )
}

async function until(probe: () => boolean, what: string): Promise<void> {
  const deadline = performance.now() + HANG_CAP_MS
  while (!probe()) {
    if (performance.now() >= deadline) throw new Error(`timed out waiting for ${what}`)
    await Bun.sleep(5)
  }
}

/** Watches the page's FIFO ledger, registry collections and directory refunds. */
function watchLedger() {
  const created = spyOn(KernelMappedPipes.prototype, "createFifo")
  const retired = spyOn(KernelMappedPipes.prototype, "rootRetired")
  const unmapped = spyOn(KernelMappedPipes.prototype, "unmapped")
  const collected = spyOn(PipePublicationRegistry.prototype, "collectProcess")
  const charged = spyOn(MappedDirectories.prototype, "mapped")
  const refunded = spyOn(MappedDirectories.prototype, "stopped")
  const spies = [created, retired, unmapped, collected, charged, refunded]
  cleanup.push(() => {
    for (const spy of spies) spy.mockRestore()
  })
  return {
    /** The FIFO pipes the kernel made, with the root each is charged to. */
    fifos: () =>
      created.mock.calls.flatMap(([rootPid], call) => {
        const handle = created.mock.results[call]?.value as PipeSharedHandle | undefined
        return handle ? [{ rootPid, pipeId: handle.id }] : []
      }),
    retired: (rootPid: number) => retired.mock.calls.some(([pid]) => pid === rootPid),
    unmapped: (pipeId: string) => unmapped.mock.calls.filter(([id]) => id === pipeId).length,
    holderCollections: () =>
      collected.mock.calls.filter(([pid]) => pid === KERNEL_FIFO_HOLDER_PID).length,
    /** The token of the directory charge the first FIFO pipe took inside `createFifo`. */
    fifoCharge: (): object => {
      const made = created.mock.invocationCallOrder[0]!
      const call = charged.mock.invocationCallOrder.findIndex((order) => order > made)
      return charged.mock.calls[call]![1]
    },
    refunds: (token: object) => refunded.mock.calls.filter(([, image]) => image === token).length,
  }
}

test(
  "an owner fault while a foreign root holds a retired creator's FIFO collects its holder row and refunds it once",
  async () => {
    const ledger = watchLedger()
    const { runtime, owner, reports } = faultableRuntime()
    await install(runtime, "/bin/creator", creatorWat(true))
    await install(runtime, "/bin/foreign", foreignWat)

    const creator = spawnCollecting(runtime, "/bin/creator")
    await until(() => creator.output().includes("open"), "the creator's open")
    const [fifo] = ledger.fifos()
    expect(ledger.fifos()).toHaveLength(1)
    const charge = ledger.fifoCharge()
    expect(ledger.refunds(charge)).toBe(0)

    const foreign = spawnCollecting(runtime, "/bin/foreign")
    const foreignResult = foreign.handle.result.then(
      (result) => result,
      (error: unknown) => error,
    )
    await until(() => foreign.output().includes("wrote"), "the foreign write")
    expect((await creator.handle.result).exit).toMatchObject({ kind: "exited", code: 0 })
    // The creator root retired, and the foreign root's end keeps its FIFO pipe and holder row.
    await until(() => ledger.retired(fifo!.rootPid), "the creator root's retirement")
    expect(ledger.fifos()).toHaveLength(1)
    expect(ledger.unmapped(fifo!.pipeId)).toBe(0)
    expect(ledger.holderCollections()).toBe(0)

    owner.workers[0]!.fail("owner fault while a foreign root holds a FIFO")
    expect(await foreignResult).toMatchObject({ name: "ProcessOwnerFault" })
    // The kernel let the pipe go once the foreign end closed with the teardown.
    await until(() => ledger.unmapped(fifo!.pipeId) > 0, "the kernel's unmap")
    await until(() => ledger.refunds(charge) > 0, "the creator directory's refund")
    expect(ledger.unmapped(fifo!.pipeId)).toBe(1)
    expect(ledger.holderCollections()).toBe(1)
    expect(ledger.refunds(charge)).toBe(1)
    expect(faultsOnly(reports)).toBe(true)
  },
  TIMEOUT,
)

test(
  "an owner fault while the creator root is still adopted sweeps around its FIFO holder row",
  async () => {
    const ledger = watchLedger()
    const { runtime, owner, reports } = faultableRuntime()
    await install(runtime, "/bin/creator", creatorWat(false))
    await install(runtime, "/bin/foreign", foreignWat)

    const creator = spawnCollecting(runtime, "/bin/creator")
    const creatorResult = creator.handle.result.then(
      (result) => result,
      (error: unknown) => error,
    )
    await until(() => creator.output().includes("open"), "the creator's open")
    const [fifo] = ledger.fifos()
    const charge = ledger.fifoCharge()
    const foreign = spawnCollecting(runtime, "/bin/foreign")
    const foreignResult = foreign.handle.result.then(
      (result) => result,
      (error: unknown) => error,
    )
    await until(() => foreign.output().includes("wrote"), "the foreign write")

    owner.workers[0]!.fail("owner fault while two roots hold a FIFO")
    expect(await creatorResult).toMatchObject({ name: "ProcessOwnerFault" })
    expect(await foreignResult).toMatchObject({ name: "ProcessOwnerFault" })
    await until(() => ledger.unmapped(fifo!.pipeId) > 0, "the kernel's unmap")
    await until(() => ledger.refunds(charge) > 0, "the creator directory's refund")
    expect(ledger.unmapped(fifo!.pipeId)).toBe(1)
    expect(ledger.refunds(charge)).toBe(1)
    // The fault's sweep skipped the holder row, which the kernel's ends still reserve under; the
    // root never retired, so the ledger never collected it either.
    expect(ledger.retired(fifo!.rootPid)).toBe(false)
    expect(ledger.holderCollections()).toBe(0)
    expect(faultsOnly(reports)).toBe(true)
  },
  TIMEOUT,
)
