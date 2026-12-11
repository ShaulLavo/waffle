import { expect, test } from "bun:test"
import { createSyntheticFile } from "../core/devices.ts"
import { EACCES, EINVAL } from "../core/control/errno.ts"
import { RIGHTS_ALL } from "../core/rights.ts"
import { SyntheticFile } from "../core/synthetic-files.ts"
import { VirtualWhence } from "../core/virtual-cursor.ts"
import { compileThreadGuest } from "../thread/guest-module.ts"
import { guestFixture } from "./threads-guest-fixture.ts"
import { guestModule, i32, i64, call, store } from "./threads-guest-module.ts"

const HOSTS_TEXT = "127.0.0.1 localhost\n::1 localhost\n"
const I32 = 0x7f
const I64 = 0x7e
const Import = { SEEK: 0, TELL: 1, PREAD: 2, PWRITE: 3, READ: 4 } as const
const imports = [
  { name: "fd_seek", params: [I32, I64, I32, I32] },
  { name: "fd_tell", params: [I32, I32] },
  { name: "fd_pread", params: [I32, I32, I32, I64, I32] },
  { name: "fd_pwrite", params: [I32, I32, I32, I64, I32] },
  { name: "fd_read", params: [I32, I32, I32, I32] },
]
type Fixture = Awaited<ReturnType<typeof guestFixture>>
type Preview1 = (...args: (number | bigint)[]) => number

/** One Preview 1 call on a descriptor, made by a thread or by the main thread. */
type Step =
  | { kind: "seek"; offset: bigint; whence: number }
  | { kind: "tell" }
  | { kind: "pread"; offset: bigint; length: number }
  | { kind: "pwrite"; offset: bigint }
  | { kind: "read"; length: number }

// Each step owns 16 bytes of output, a 16-byte buffer and an iovec, after its errno word.
const ERRNOS = 64
const OUT = 256
const IOVECS = 512
const BUFFERS = 768
const out = (index: number) => OUT + index * 16
const iovec = (index: number) => IOVECS + index * 8
const buffer = (index: number) => BUFFERS + index * 16

function guestStep(fd: number, step: Step, index: number): number[] {
  const at = out(index)
  if (step.kind === "seek")
    return i32(fd).concat(i64(step.offset), i32(step.whence), i32(at), call(Import.SEEK))
  if (step.kind === "tell") return i32(fd).concat(i32(at), call(Import.TELL))
  if (step.kind === "pread")
    return i32(fd).concat(i32(iovec(index)), i32(1), i64(step.offset), i32(at), call(Import.PREAD))
  if (step.kind === "pwrite")
    return i32(fd).concat(i32(iovec(index)), i32(1), i64(step.offset), i32(at), call(Import.PWRITE))
  return i32(fd).concat(i32(iovec(index)), i32(1), i32(at), call(Import.READ))
}

function mainStep(main: Record<string, Preview1>, fd: number, step: Step, index: number): number {
  const at = out(index)
  if (step.kind === "seek") return main.fd_seek!(fd, step.offset, step.whence, at)
  if (step.kind === "tell") return main.fd_tell!(fd, at)
  if (step.kind === "pread") return main.fd_pread!(fd, iovec(index), 1, step.offset, at)
  if (step.kind === "pwrite") return main.fd_pwrite!(fd, iovec(index), 1, step.offset, at)
  return main.fd_read!(fd, iovec(index), 1, at)
}

function stepLength(step: Step): number {
  return step.kind === "pread" || step.kind === "read" ? step.length : 4
}

/** Point each step's iovec at its buffer and clear its output. */
function prepare(memory: WebAssembly.Memory, steps: readonly Step[]): void {
  const view = new DataView(memory.buffer)
  new Uint8Array(memory.buffer, ERRNOS, BUFFERS + steps.length * 16 - ERRNOS).fill(0)
  for (const [index, step] of steps.entries()) {
    view.setUint32(iovec(index), buffer(index), true)
    view.setUint32(iovec(index) + 4, stepLength(step), true)
  }
}

/** Each step's errno, its offset or byte count, and the bytes its buffer received. */
function outcomes(memory: WebAssembly.Memory, errnos: readonly number[], steps: readonly Step[]) {
  const view = new DataView(memory.buffer)
  const decoder = new TextDecoder()
  return steps.map((step, index) => {
    const errno = errnos[index]!
    if (step.kind === "seek" || step.kind === "tell")
      return { errno, offset: view.getBigUint64(out(index), true) }
    const count = view.getUint32(out(index), true)
    return {
      errno,
      count,
      text: decoder.decode(new Uint8Array(memory.buffer, buffer(index), count)),
    }
  })
}

function mainImports(fixture: Fixture): Record<string, Preview1> {
  const module = new WebAssembly.Module(guestModule({ imports }))
  fixture.wasi.bindMemory(fixture.memory)
  const bound = fixture.wasi.imports(module, { env: { memory: fixture.memory } })
  return bound.wasi_snapshot_preview1 as Record<string, Preview1>
}

async function runThread(fixture: Fixture, fd: number, steps: readonly Step[]) {
  const body = steps.flatMap((step, index) => store(ERRNOS + index * 4, guestStep(fd, step, index)))
  const module = await compileThreadGuest(guestModule({ imports, initial: body }))
  const guest = fixture.launch(module, { kind: "initial" })
  await guest.ready
  guest.enter()
  await guest.idle
  return Array.from(new Int32Array(fixture.memory.buffer, ERRNOS, steps.length))
}

function openHosts(fixture: Fixture): number {
  return fixture.descriptors.open(
    createSyntheticFile(SyntheticFile.HOSTS, HOSTS_TEXT),
    RIGHTS_ALL,
    RIGHTS_ALL,
  )
}

const end = BigInt(HOSTS_TEXT.length)
const steps: readonly Step[] = [
  { kind: "seek", offset: 10n, whence: VirtualWhence.SET },
  { kind: "tell" },
  { kind: "seek", offset: 3n, whence: VirtualWhence.CUR },
  { kind: "pread", offset: 0n, length: 9 },
  { kind: "tell" },
  { kind: "read", length: 6 },
  { kind: "pread", offset: end - 4n, length: 16 },
  { kind: "pread", offset: end + 5n, length: 4 },
  { kind: "pwrite", offset: 0n },
  { kind: "seek", offset: -10n, whence: VirtualWhence.SET },
  { kind: "seek", offset: -10n, whence: VirtualWhence.END },
  { kind: "read", length: 9 },
  { kind: "tell" },
]
const expected = [
  { errno: 0, offset: 10n },
  { errno: 0, offset: 10n },
  { errno: 0, offset: 13n },
  { errno: 0, count: 9, text: "127.0.0.1" },
  { errno: 0, offset: 13n },
  { errno: 0, count: 6, text: "alhost" },
  { errno: 0, count: 4, text: "ost\n" },
  { errno: 0, count: 0, text: "" },
  { errno: EACCES, count: 0, text: "" },
  { errno: EINVAL, offset: 0n },
  { errno: 0, offset: end - 10n },
  { errno: 0, count: 9, text: "localhost" },
  { errno: 0, offset: end - 1n },
]

test("a thread seeks, tells, preads and pwrites a synthetic /etc file as the main thread does", async () => {
  const fixture = await guestFixture()
  try {
    const main = mainImports(fixture)
    const threadFd = openHosts(fixture)
    const mainFd = openHosts(fixture)
    prepare(fixture.memory, steps)
    const thread = outcomes(fixture.memory, await runThread(fixture, threadFd, steps), steps)
    prepare(fixture.memory, steps)
    const errnos = steps.map((step, index) => mainStep(main, mainFd, step, index))
    expect(outcomes(fixture.memory, errnos, steps)).toEqual(expected)
    expect(thread).toEqual(expected)
    expect(fixture.failures).toEqual([])
  } finally {
    await fixture.dispose()
  }
})

test("a thread and the main thread move one offset on a synthetic /etc file", async () => {
  const fixture = await guestFixture()
  try {
    const main = mainImports(fixture)
    const fd = openHosts(fixture)
    const shared: readonly Step[] = [
      { kind: "tell" },
      { kind: "read", length: 4 },
      { kind: "tell" },
      { kind: "seek", offset: 2n, whence: VirtualWhence.CUR },
    ]
    prepare(fixture.memory, shared)
    const view = new DataView(fixture.memory.buffer)
    // The main thread moves the offset before the thread's first call and after each of its reads.
    const mainOffsets: bigint[] = []
    const mainSeek = (offset: bigint, whence: number) => {
      expect(main.fd_seek!(fd, offset, whence, 40)).toBe(0)
      mainOffsets.push(view.getBigUint64(40, true))
    }
    mainSeek(6n, VirtualWhence.SET)
    let calls = 0
    fixture.setAfterDispatch(() => {
      calls++
      if (calls === 2) mainSeek(5n, VirtualWhence.CUR)
      if (calls === 4) mainSeek(0n, VirtualWhence.CUR)
    })
    const errnos = await runThread(fixture, fd, shared)
    expect(outcomes(fixture.memory, errnos, shared)).toEqual([
      { errno: 0, offset: 6n },
      { errno: 0, count: 4, text: "0.1 " },
      { errno: 0, offset: 15n },
      { errno: 0, offset: 17n },
    ])
    expect(mainOffsets).toEqual([6n, 15n, 17n])
    expect(main.fd_tell!(fd, 48)).toBe(0)
    expect(view.getBigUint64(48, true)).toBe(17n)
    expect(fixture.failures).toEqual([])
  } finally {
    await fixture.dispose()
  }
})
