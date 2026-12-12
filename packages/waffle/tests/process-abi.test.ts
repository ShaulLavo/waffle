import { observePipePoll } from "../browser/operations/guest.js"
import { OperationOwner } from "../browser/operations/owner.js"
import { createOperationWriters } from "../browser/operations/writer.js"
import { MAIN_THREAD_ID } from "../proc/directory/arbiter.ts"
import { PollKind } from "../proc/abi/poll.js"
import { assertDescriptorKinds } from "./fixtures/fd-kind-cases.js"
import { controlWait, controlLoad, controlExchange } from "../proc/control.js"

import { afterEach, expect, spyOn, test } from "bun:test"
import { Worker } from "node:worker_threads"
import type { PipeEndpointHandle } from "../proc/pipes.js"
import { DescriptorTable, type Stream } from "../core/descriptors.js"
import { Wasi } from "../core/wasi.js"
import { EBUSY } from "../core/control/errno.js"
import { createNullDevice } from "../core/devices.js"
import { TestVfs, createTestVfsConnection } from "./vfs-test-fs.js"
import { VfsRuntimeClient } from "../vfs/runtime-bridge.js"
import { ProcessABI, ProcessSignalExit, type ProcessABIOptions } from "../proc/abi.js"
import { ExecutableRegistry } from "../proc/registry.js"
import { ProcessSupervisor } from "../proc/supervisor.js"
import { ownedSupervisor, threadedOwnedSupervisor } from "./support/owned-supervisor.js"
import { ProcessTable, type ProcessRecord } from "../proc/table.js"
import {
  ProcessErrno,
  ProcessError,
  ProcessExitKind,
  Signal,
  type SpawnRequest,
} from "../proc/types.js"
import { claimOutcome, outcomeWord } from "../proc/outcome.js"
import { SIGNAL_PENDING, signalPending } from "../proc/signals.js"

type WakeRegisteringStream = Stream & {
  registerWake(wake: Int32Array): (() => void) | void
}

const ALL = (1n << 29n) - 1n
function openWakeStream(descriptors: DescriptorTable, stream: WakeRegisteringStream): number {
  return descriptors.open(stream, ALL, ALL)
}
const encoder = new TextEncoder(),
  decoder = new TextDecoder()
const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0).toReversed()) cleanup()
})
function fixture(overrides: Partial<ProcessABIOptions> = {}, table?: ProcessTable) {
  const fs = new TestVfs(),
    descriptors = new DescriptorTable()
  const supervisor = new ProcessSupervisor({
    ...(table ? { table } : {}),
    registry: new ExecutableRegistry(),
    launch() {
      throw new Error("not launched by synchronous tests")
    },
  })
  const pid = supervisor.createRoot({ descriptors })
  cleanups.push(() => {
    fs.close()
    supervisor.dispose()
  })
  // A plain supervisor serves no spawns: spawning tests use the owner fixtures below.
  return guestFixture(supervisor, pid, descriptors, fs, overrides)
}

const childModule = new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]))
function childRegistry(): ExecutableRegistry {
  const registry = new ExecutableRegistry()
  registry.register("fixture", { module: childModule, adapter: "fixture" })
  return registry
}
function childRequest(job = 0): SpawnRequest {
  return {
    executable: "fixture",
    argv: ["fixture", "a b"],
    env: { A: "b" },
    cwd: "/",
    job,
    fds: [],
  }
}

/**
 * A root guest whose children come from the process owner and are admitted by the page broker.
 * The guest's ABI is served by the page's supervisor; children start and keep running until a
 * test ends them.
 */
function ownedFixture(overrides: Partial<ProcessABIOptions> = {}) {
  const owned = ownedSupervisor({ registry: childRegistry(), launch: () => ({ terminate() {} }) })
  const fs = new TestVfs()
  cleanups.push(() => {
    fs.close()
    owned.dispose()
  })
  const { supervisor, root } = owned
  const guest = guestFixture(
    supervisor,
    root,
    supervisor.get(root)!.image.descriptors,
    fs,
    overrides,
  )
  return {
    ...guest,
    /** An admitted child of `parentPid` (the root by default) in job `job`. */
    child: (job = 0, parentPid?: number) => owned.spawn(childRequest(job), parentPid),
    /** Waits until the child's exit is published; it publishes after the physical stop. */
    exited: (pid: number, parentPid = root) => supervisor.waitForExit(parentPid, pid),
  }
}

/**
 * A root guest served the way a Worker guest is: the ABI's service is the root's worker client,
 * whose blocking `spawn` waits on a process owner on its own thread.
 */
async function threadedFixture(overrides: Partial<ProcessABIOptions> = {}) {
  const threaded = await threadedOwnedSupervisor({
    registry: childRegistry(),
    launch: () => ({ terminate() {} }),
  })
  const fs = new TestVfs()
  cleanups.push(() => {
    fs.close()
    threaded.dispose()
  })
  const { client } = threaded
  const guest = guestFixture(threaded.supervisor, threaded.root, threaded.descriptors, fs, {
    processIdentity: client.processIdentity,
    service: client,
    wake: client.wake,
    signals: client.signals,
    // The guest's spawn blocks on the owner thread, so it parks on the ABI's real wait.
    wait: undefined,
    ...overrides,
  })
  /** The page's admission of a child the guest's spawn committed. */
  const admitted = async (pid: number) => {
    expect(pid).toBeGreaterThan(0)
    await threaded.owner.admitted(pid)
    return threaded.supervisor.get(pid)!
  }
  return { ...guest, admitted }
}

function guestFixture(
  supervisor: ProcessSupervisor,
  pid: number,
  descriptors: DescriptorTable,
  fs: TestVfs,
  overrides: Partial<ProcessABIOptions>,
) {
  const signals = supervisor.get(pid)!
  const memory = new WebAssembly.Memory({ initial: 1, maximum: 2 })
  let waits = 0
  const abi = new ProcessABI({
    processIdentity: supervisor.get(pid)!.processIdentity,
    memory,
    descriptors,
    fs,
    pid,
    service: supervisor,
    wake: new Int32Array(new SharedArrayBuffer(4)),
    signals,
    wait() {
      waits++
      throw new Error("nonblocking call slept")
    },
    ...overrides,
  })
  const bytes = () => new Uint8Array(memory.buffer),
    view = () => new DataView(memory.buffer)
  const put = (text: string, at = 2048) => {
    const data = encoder.encode(text)
    bytes().set(data, at)
    return data.length
  }
  const spawn = (fds: { child: number; parent: number }[] = [], job = 0) => {
    const length = put(
      JSON.stringify({
        executable: "fixture",
        argv: ["fixture", "a b"],
        env: { A: "b" },
        cwd: "/tmp",
        job,
        fds,
      }),
    )
    return abi.imports.spawn!(2048, length)
  }
  const pipe = () => {
    expect(abi.imports.pipe!(32)).toBe(0)
    return [view().getUint32(32, true), view().getUint32(36, true)] as const
  }
  const sub = (index: number, kind: number, id: number, userdata = BigInt(index + 1)) => {
    const at = 256 + index * 16
    view().setUint32(at, kind, true)
    view().setUint32(at + 4, id, true)
    view().setBigUint64(at + 8, userdata, true)
  }
  return {
    fs,
    descriptors,
    supervisor,
    pid,
    signals,
    memory,
    abi,
    bytes,
    view,
    put,
    spawn,
    pipe,
    sub,
    waits: () => waits,
  }
}

test("fill_stdio installs only the requested vacant standard descriptor", () => {
  const f = fixture()
  const fill = f.abi.imports.fill_stdio!
  for (const invalid of [-1, 3, 1_000_000]) expect(fill(invalid)).toBe(-ProcessErrno.INVAL)
  expect(f.descriptors.get(3)).toBeUndefined()
  expect(fill(2)).toBe(0)
  expect(f.descriptors.get(0)).toBeUndefined()
  expect(f.descriptors.get(1)).toBeUndefined()
  const first = f.descriptors.get(2)!
  expect(first.rightsInheriting).toBe(0n)
  expect(f.abi.imports.read!(2, 64, 4)).toBe(0)
  expect(f.abi.imports.write!(2, 64, 4)).toBe(4)
  expect(f.descriptors.setCloexec(2, true)).toBe(0)
  expect(fill(2)).toBe(0)
  expect(f.descriptors.get(2)!.description).toBe(first.description)
  expect(f.descriptors.closeOnExec(2)).toBe(true)
  f.descriptors.reserve(0)
  expect(fill(0)).toBe(-EBUSY)
  expect(f.descriptors.get(0)).toBeUndefined()
  expect(fill(1)).toBe(0)
  expect(f.descriptors.closeOnExec(1)).toBe(false)
  expect(f.descriptors.rootPreopen()).toBeUndefined()
})

test("fd_kind is local, needs no rights and preserves every resource's state", () => {
  const f = fixture()
  const unused = (): never => {
    throw new Error("fd_kind must not read memory, wait or contact a service")
  }
  const abi = new ProcessABI({
    processIdentity: f.supervisor.get(f.pid)!.processIdentity,
    memory: unused,
    descriptors: f.descriptors,
    fs: new Proxy(f.fs, { get: unused }),
    pid: f.pid,
    service: new Proxy(f.supervisor, { get: unused }),
    signals: new Proxy(f.signals, { get: unused }),
    wait: unused,
  })
  assertDescriptorKinds(f.descriptors, abi.imports.fd_kind!)
  const [reader, writer] = f.pipe()
  expect(abi.imports.fd_kind!(reader)).toBe(1)
  expect(abi.imports.fd_kind!(writer)).toBe(1)
  const duplicate = abi.imports.dup!(reader)
  expect(abi.imports.fd_kind!(duplicate)).toBe(1)
  f.descriptors.close(reader)
  expect(abi.imports.fd_kind!(reader)).toBe(-8)
  expect(abi.imports.fd_kind!(duplicate)).toBe(1)
})

test("getpid returns each caller's own runtime identity, not its parent or job", async () => {
  const f = ownedFixture()
  const child = await f.child()
  const record = f.supervisor.get(child)!
  const childABI = new ProcessABI({
    processIdentity: record.processIdentity,
    memory: f.memory,
    descriptors: record.image.descriptors,
    fs: f.fs,
    pid: child,
    service: f.supervisor,
    signals: record,
  })
  expect(f.abi.imports.getpid!()).toBe(f.pid)
  expect(childABI.imports.getpid!()).toBe(child)
  expect(child).toBeGreaterThan(0)
  expect(child).not.toBe(f.pid)
  expect(f.waits()).toBe(0)
})

for (const pid of [37, 0x7fffffff])
  test(`Wasm getpid returns positive i32 ${pid} without memory, service or wait access`, () => {
    const f = fixture()
    const unused = (): never => {
      throw new Error("getpid must remain local and nonblocking")
    }
    const abi = new ProcessABI({
      processIdentity: f.supervisor.get(f.pid)!.processIdentity,
      memory: unused,
      descriptors: f.descriptors,
      fs: f.fs,
      pid,
      service: new Proxy(f.supervisor, { get: unused }),
      signals: f.signals,
      wait: unused,
    })
    const guest = new WebAssembly.Instance(guestModule(), {
      env: { memory: f.memory },
      runtime_proc: abi.imports,
    })
    expect((guest.exports.getpid as () => number)()).toBe(pid)
    expect(f.waits()).toBe(0)
  })

test("spawn decodes resizable guest memory through a fixed WebIDL buffer", async () => {
  const f = await threadedFixture()
  const memory = f.memory as WebAssembly.Memory & { toResizableBuffer(): ArrayBuffer }
  const buffer = memory.toResizableBuffer()
  expect(buffer.resizable).toBe(true)
  const nativeDecode = TextDecoder.prototype.decode
  // TextDecoder's BufferSource does not permit resizable buffers. Enforce that WebIDL
  // contract even on hosts whose decoder currently accepts them.
  const strictDecode = spyOn(TextDecoder.prototype, "decode").mockImplementation(function (
    this: TextDecoder,
    input,
    options,
  ) {
    const storage = ArrayBuffer.isView(input) ? input.buffer : input
    if (storage instanceof ArrayBuffer && storage.resizable)
      throw new TypeError("resizable BufferSource is not allowed")
    return nativeDecode.call(this, input, options)
  })
  try {
    expect(() => decoder.decode(new Uint8Array(buffer, 2048, 1))).toThrow(
      "resizable BufferSource is not allowed",
    )
    const request = {
      executable: "fixture",
      argv: ["fixture", "日本語"],
      env: { A: "é" },
      cwd: "/tmp",
      job: 0,
      fds: [],
    }
    const child = await f.admitted(f.abi.imports.spawn!(2048, f.put(JSON.stringify(request))))
    expect(child.image.request!.argv).toEqual(request.argv)
    expect(child.image.request!.env).toEqual(request.env)
    f.memory.grow(1)
    expect(f.spawn()).toBeGreaterThan(0)
    expect(f.abi.imports.spawn!(2048, f.put("not json"))).toBe(-28)
    f.bytes()[2048] = 0xff
    expect(f.abi.imports.spawn!(2048, 1)).toBe(-28)
  } finally {
    strictDecode.mockRestore()
  }
})

test("spawn rejects malformed descriptions, invalid bindings and out-of-bounds memory", async () => {
  const f = await threadedFixture()
  for (const value of [
    "not json",
    "null",
    "{}",
    JSON.stringify({ executable: "x", argv: [4], env: {}, cwd: "/", job: 0, fds: [] }),
  ]) {
    expect(f.abi.imports.spawn!(2048, f.put(value))).toBe(-28)
  }
  expect(f.spawn([{ child: 3, parent: 9999 }])).toBe(-8)
  const [, write] = f.pipe()
  expect(
    f.spawn([
      { child: 3, parent: write },
      { child: 3, parent: write },
    ]),
  ).toBe(-28)
  expect(f.abi.imports.spawn!(65535, 2)).toBe(-21)
  expect(f.abi.imports.pipe!(65532)).toBe(-21)
  expect(f.abi.imports.dup!(9999)).toBe(-8)
})

test("pipe reads and writes are nonblocking, partial, zero-length, EOF and EPIPE aware", () => {
  const f = fixture({ pipeCapacity: 8 })
  const [read, write] = f.pipe()
  const length = f.put("abcdefghij")
  expect(f.abi.imports.read!(read, 4096, 0)).toBe(0)
  expect(f.abi.imports.read!(read, 4096, 2)).toBe(-6)
  expect(f.abi.imports.write!(write, 2048, length)).toBe(8)
  expect(f.abi.imports.write!(write, 2048, 0)).toBe(0)
  expect(f.abi.imports.write!(write, 2048, 1)).toBe(-6)
  expect(f.abi.imports.read!(read, 4096, 2)).toBe(2)
  expect(decoder.decode(f.bytes().subarray(4096, 4098))).toBe("ab")
  const duplicate = f.abi.imports.dup!(write)
  f.descriptors.close(write)
  expect(f.abi.imports.read!(read, 4096, 9)).toBe(6)
  expect(f.abi.imports.read!(read, 4096, 1)).toBe(-6)
  f.descriptors.close(duplicate)
  expect(f.abi.imports.read!(read, 4096, 1)).toBe(0)
  const [otherRead, otherWrite] = f.pipe()
  f.descriptors.close(otherRead)
  expect(f.abi.imports.write!(otherWrite, 2048, 0)).toBe(0)
  expect(f.abi.imports.write!(otherWrite, 2048, 1)).toBe(-64)
  expect(f.waits()).toBe(0)
})

test("dup preserves write order for 2>&1 and shares the ordinary preview1 fd path", () => {
  const f = fixture()
  const [read, stdout] = f.pipe(),
    stderr = f.abi.imports.dup!(stdout)
  f.put("one-two")
  expect(f.abi.imports.write!(stdout, 2048, 4)).toBe(4)
  const wasi = new Wasi({
    args: [],
    env: {},
    fs: f.fs,
    preopens: {},
    stdout() {},
    stderr() {},
    sleep() {
      throw new Error("ready pipe blocked")
    },
  })
  wasi.start({ exports: { memory: f.memory, _start() {} } } as unknown as WebAssembly.Instance)
  wasi.descriptors.inherit(9, f.descriptors.get(stderr)!)
  wasi.descriptors.inherit(10, f.descriptors.get(read)!)
  cleanups.push(() => wasi.descriptors.dispose())
  f.view().setUint32(64, 2052, true)
  f.view().setUint32(68, 3, true)
  const functions = (
    wasi as unknown as { functions(): Record<string, (...args: number[]) => number> }
  ).functions()
  expect(functions.fd_write!(9, 64, 1, 80)).toBe(0)
  expect(f.view().getUint32(80, true)).toBe(3)
  let received = 0
  while (received < 7) {
    f.view().setUint32(64, 4096 + received, true)
    f.view().setUint32(68, 7 - received, true)
    expect(functions.fd_read!(10, 64, 1, 80)).toBe(0)
    const count = f.view().getUint32(80, true)
    expect(count).toBeGreaterThan(0)
    expect(count).toBeLessThanOrEqual(7 - received)
    received += count
  }
  expect(decoder.decode(f.bytes().subarray(4096, 4103))).toBe("one-two")
})

test("runtime_proc handles files in the existing fd namespace and shares offsets with dup", () => {
  const f = fixture()
  const root = f.fs.preopen("/")
  const resolved = f.fs.resolve(root, "data")
  if (typeof resolved === "number") throw new Error("resolve failed")
  const handle = f.fs.create(resolved, "file")
  if (typeof handle !== "number") throw new Error("create failed")
  f.fs.retain(handle)
  const fd = f.descriptors.open({ kind: "file", handle, append: false }, ALL, ALL, () =>
    f.fs.release(handle),
  )
  f.put("abcdef")
  expect(f.abi.imports.write!(fd, 2048, 6)).toBe(6)
  const file = f.descriptors.get(fd)!.resource
  if (file.kind !== "file") throw new Error("not file")
  f.fs.seek(file.handle, 0n, "set")
  const duplicate = f.abi.imports.dup!(fd)
  expect(f.abi.imports.read!(fd, 4096, 2)).toBe(2)
  expect(f.abi.imports.read!(duplicate, 4098, 4)).toBe(4)
  expect(decoder.decode(f.bytes().subarray(4096, 4102))).toBe("abcdef")
  expect(f.fs.seek(file.handle, 0n, "current")).toBe(6n)
  expect(f.abi.imports.read!(duplicate, 4096, 2)).toBe(0)
  expect(f.fs.setFileFlags(file.handle, 1)).toBe(0)
  file.append = true
  f.fs.seek(file.handle, 0n, "set")
  expect(f.abi.imports.write!(duplicate, 2048, 2)).toBe(2)
  expect(f.fs.seek(file.handle, 0n, "current")).toBe(8n)
  f.sub(0, 0, fd)
  f.sub(1, 1, duplicate)
  expect(f.abi.imports.poll!(256, 2, 0, 512)).toBe(2)
})

test("file errors and capability checks do not advance offsets or write guest buffers", () => {
  const f = fixture()
  const directory = f.descriptors.open({ kind: "directory", handle: f.fs.preopen("/") }, ALL, ALL)
  expect(f.abi.imports.read!(directory, 4096, 1)).toBe(-31)
  const denied = f.descriptors.open(
    {
      kind: "terminal",
      read() {
        throw new Error("denied read")
      },
      write() {
        throw new Error("denied write")
      },
      readiness: () => ({ readable: true, writable: true, hangup: false }),
    },
    0n,
    0n,
  )
  expect(f.abi.imports.read!(denied, 4096, 1)).toBe(-76)
  expect(f.abi.imports.write!(denied, 2048, 1)).toBe(-76)
  const [read, write] = f.pipe()
  expect(f.abi.imports.read!(read, 65535, 2)).toBe(-21)
  expect(f.abi.imports.write!(write, 65535, 2)).toBe(-21)
  expect(f.abi.imports.read!(write, 4096, 1)).toBe(-76)
  expect(f.abi.imports.write!(read, 2048, 1)).toBe(-76)
})

test("wait emits little-endian exit/signal records and consumes each child once", async () => {
  const f = ownedFixture()
  const normal = await f.child(),
    signaled = await f.child()
  f.supervisor.exit(normal, 23)
  await f.exited(normal)
  expect(f.abi.imports.waitid!(1, normal, 5, 64)).toBe(0)
  expect([
    f.view().getInt32(64, true),
    f.view().getInt32(68, true),
    f.view().getInt32(72, true),
    f.view().getInt32(76, true),
    f.view().getInt32(80, true),
  ]).toEqual([normal, 1, 23, 0, 17])
  expect(f.abi.imports.waitid!(1, normal, 5, 64)).toBe(-12)
  expect(f.abi.imports.kill!(signaled, Signal.SIGTERM)).toBe(0)
  await f.exited(signaled)
  expect(f.abi.imports.waitid!(1, signaled, 5, 64)).toBe(0)
  expect([
    f.view().getInt32(64, true),
    f.view().getInt32(68, true),
    f.view().getInt32(72, true),
    f.view().getInt32(76, true),
    f.view().getInt32(80, true),
  ]).toEqual([signaled, 2, 15, 0, 17])
  expect(f.abi.imports.waitid!(1, 99999, 5, 64)).toBe(-12)
  expect(f.abi.imports.kill!(99999, 2)).toBe(-71)
  expect(f.abi.imports.kill!(f.pid, 32)).toBe(-28)
  expect(f.abi.imports.job_of!(99999)).toBe(-71)
})

test("kill_job terminates joined descendants while preserving independent background jobs", async () => {
  const f = ownedFixture()
  const child = await f.child(),
    job = f.abi.imports.job_of!(child)
  const sibling = await f.child(job),
    background = await f.child(-1)
  expect(f.abi.imports.kill_job!(job, Signal.SIGKILL)).toBe(0)
  for (const pid of [child, sibling]) {
    await f.exited(pid)
    expect(f.abi.imports.waitid!(1, pid, 5, 64)).toBe(0)
    expect(f.view().getInt32(68, true)).toBe(2)
    expect(f.view().getInt32(72, true)).toBe(9)
  }
  expect(f.abi.imports.waitid!(1, background, 5, 64)).toBe(0)
  expect(f.view().getInt32(64, true)).toBe(0)
  expect(f.abi.imports.kill_job!(99999, 2)).toBe(-71)
})

test("poll uses exact 16-byte subscription/event layouts with opaque u64 userdata", async () => {
  const f = ownedFixture()
  const [read, write] = f.pipe()
  f.put("x")
  f.abi.imports.write!(write, 2048, 1)
  const child = await f.child()
  f.supervisor.exit(child, 0)
  await f.exited(child)
  const tag = 0xfedcba9876543210n
  f.sub(0, 0, read, tag)
  f.sub(1, 1, write, 0x1020304050607080n)
  f.sub(2, 2, child, 9n)
  f.bytes().fill(0xaa, 512, 576)
  expect(f.abi.imports.poll!(256, 3, 0, 512)).toBe(3)
  expect(f.view().getBigUint64(512, true)).toBe(tag)
  expect(f.view().getUint32(520, true)).toBe(0)
  expect(f.view().getUint32(524, true)).toBe(0)
  expect(f.view().getBigUint64(528, true)).toBe(0x1020304050607080n)
  expect(f.view().getUint32(536, true)).toBe(1)
  expect(f.view().getUint32(540, true)).toBe(0)
  expect(f.view().getBigUint64(544, true)).toBe(9n)
  expect(f.view().getUint32(552, true)).toBe(2)
  expect(f.view().getUint32(556, true)).toBe(0)
  expect(f.bytes()[560]).toBe(0xaa)
})

test("zero-time read observation preserves files, null and both pipe directions", () => {
  const f = fixture()
  const root = f.fs.preopen("/")
  const resolved = f.fs.resolve(root, "read-ready")
  if (typeof resolved === "number") throw new Error("resolve failed")
  const handle = f.fs.create(resolved, "file")
  if (typeof handle !== "number") throw new Error("create failed")
  f.fs.retain(handle)
  expect(f.fs.write(handle, [encoder.encode("abc")], 0)).toBe(3)
  f.fs.seek(handle, 1n, "set")
  const file = { kind: "file" as const, handle, append: false }
  const owner = f.descriptors.open(file, ALL, ALL, () => f.fs.release(handle))
  const writeOnly = f.descriptors.dup(owner)
  f.descriptors.get(writeOnly)!.rightsBase &= ~(1n << 1n)
  const nullFd = f.descriptors.open(createNullDevice(), ALL & ~(1n << 1n), ALL)
  const observe = (fd: number, expected: number) => {
    const entry = f.descriptors.get(fd)!
    const references = entry.description.references
    f.sub(0, 0, fd, 0n)
    expect(f.abi.imports.poll!(256, 1, 0, 512)).toBe(expected)
    expect(entry.description.references).toBe(references)
  }
  observe(owner, 1)
  observe(writeOnly, 1)
  observe(nullFd, 1)
  expect(f.fs.seek(handle, 0n, "current")).toBe(1n)
  expect(f.abi.imports.read!(writeOnly, 4096, 1)).toBe(-76)
  expect(f.abi.imports.read!(nullFd, 4096, 1)).toBe(-76)
  expect(f.abi.imports.read!(owner, 4096, 2)).toBe(2)
  expect(decoder.decode(f.bytes().subarray(4096, 4098))).toBe("bc")
  observe(owner, 1)
  expect(f.fs.seek(handle, 0n, "current")).toBe(3n)

  const [reader, writer] = f.pipe()
  observe(reader, 0)
  observe(writer, 0)
  f.put("x")
  expect(f.abi.imports.write!(writer, 2048, 1)).toBe(1)
  observe(reader, 1)
  observe(writer, 0)
  expect(f.abi.imports.read!(writer, 4096, 1)).toBe(-76)
  expect(f.abi.imports.read!(reader, 4096, 1)).toBe(1)
  expect(f.bytes()[4096]).toBe(120)
  observe(reader, 0)
  f.descriptors.close(writer)
  observe(reader, 1)
  expect(f.abi.imports.read!(reader, 4096, 1)).toBe(0)

  const [lastReader, brokenWriter] = f.pipe()
  f.descriptors.close(lastReader)
  observe(brokenWriter, 1)
  expect(f.view().getUint32(524, true)).toBe(1)
  expect(f.abi.imports.read!(brokenWriter, 4096, 1)).toBe(-76)
  f.sub(0, 0, 0x7fffffff, 0n)
  expect(f.abi.imports.poll!(256, 1, 0, 512)).toBe(-8)
  expect(f.waits()).toBe(0)
})

test("zero-time poll never waits and pending signals leave ready data untouched", () => {
  const f = fixture()
  const [reader, writer] = f.pipe()
  f.sub(0, 0, reader, 0n)
  expect(f.abi.imports.poll!(256, 1, 0, 512)).toBe(0)
  expect(f.abi.imports.poll!(256, 0, 0, 512)).toBe(0)
  f.put("x")
  expect(f.abi.imports.write!(writer, 2048, 1)).toBe(1)
  expect(f.abi.imports.signal!(Signal.SIGINT, 2)).toBe(0)
  f.supervisor.kill(f.pid, Signal.SIGINT)
  f.bytes().fill(0xaa, 512, 528)
  expect(f.abi.imports.poll!(256, 1, 0, 512)).toBe(0)
  expect(Array.from(f.bytes().subarray(512, 528))).toEqual(Array(16).fill(0xaa))
  expect(f.abi.imports.interrupted!()).toBe(Signal.SIGINT)
  expect(f.abi.imports.poll!(256, 1, 0, 512)).toBe(1)
  expect(f.abi.imports.read!(reader, 4096, 1)).toBe(1)
  expect(f.bytes()[4096]).toBe(120)
  expect(f.waits()).toBe(0)
})

test("poll waits for readiness, hangup, child exit or interrupt, not read/write/wait", async () => {
  let tick = 0,
    action: () => void = () => {}
  const f = ownedFixture({
    now: () => tick,
    wait(ms) {
      tick += ms
      action()
    },
  })
  const [read, write] = f.pipe()
  f.sub(0, 0, read)
  expect(f.abi.imports.read!(read, 4096, 1)).toBe(-6)
  expect(tick).toBe(0)
  action = () => {
    f.put("x")
    f.abi.imports.write!(write, 2048, 1)
  }
  expect(f.abi.imports.poll!(256, 1, 100, 512)).toBe(1)
  expect(tick).toBeGreaterThan(0)
  f.abi.imports.read!(read, 4096, 1)
  action = () => f.descriptors.close(write)
  expect(f.abi.imports.poll!(256, 1, -1, 512)).toBe(1)
  expect(f.view().getUint32(524, true)).toBe(1)
  const child = await f.child()
  f.sub(0, 2, child)
  action = () => f.supervisor.exit(child, 0)
  expect(f.abi.imports.poll!(256, 1, -1, 512)).toBe(1)
  f.sub(0, 0, f.pipe()[0])
  expect(f.abi.imports.signal!(Signal.SIGINT, 2)).toBe(0)
  action = () => f.supervisor.kill(f.pid, Signal.SIGINT)
  expect(f.abi.imports.poll!(256, 1, -1, 512)).toBe(0)
  expect(f.abi.imports.interrupted!()).toBe(Signal.SIGINT)
})

test("pipe diagnostics distinguish a poll failure from SIGINT after the wait guard returns", () => {
  const failure = new Error("poll rescan failed")
  let interrupt = false
  const f = fixture({
    wait(_ms, word, expected): void {
      if (!(word instanceof Int32Array)) throw new Error("expected the pipe wake word")
      observer.wait(0, word, expected)
      if (!interrupt) throw failure
      f.supervisor.kill(f.pid, Signal.SIGINT)
    },
  })
  const owner = new OperationOwner(
    (length) => new SharedArrayBuffer(length),
    () => true,
  )
  const observer = observePipePoll({
    writer: createOperationWriters(owner.enroll(f.pid, 1, MAIN_THREAD_ID)!).pipe,
    entered: () => true,
    memory: () => f.memory,
    descriptors: f.descriptors,
    checkActive() {},
  })
  f.sub(0, PollKind.FD_READ, f.pipe()[0])
  const poll = observer.wrap(f.abi.imports.poll!)
  const read = () => poll(256, 1, -1, 512)
  expect(read).toThrow(failure)
  expect(owner.snapshot()).toMatchObject({
    owned: [
      {
        pipeReadWait: {
          failed: 1,
          cancelled: 0,
          latest: { phase: "failed", reason: "poll-error" },
        },
      },
    ],
  })

  interrupt = true
  expect(read).toThrow(ProcessSignalExit)
  expect(owner.snapshot()).toMatchObject({
    owned: [
      {
        pipeReadWait: {
          failed: 1,
          cancelled: 1,
          latest: { phase: "cancelled", reason: "process-stop" },
        },
      },
    ],
  })
})

test("poll timeout, invalid subscriptions and filesystem completion do not corrupt output", () => {
  let tick = 0,
    complete = false
  const f = fixture({
    now: () => tick,
    wait(ms) {
      tick += ms
      complete = true
    },
  })
  f.sub(0, 0, f.pipe()[0])
  expect(f.abi.imports.poll!(256, 1, 7, 512)).toBe(0)
  expect(tick).toBe(7)
  f.sub(0, 10, 0)
  expect(f.abi.imports.poll!(256, 1, 0, 512)).toBe(-28)
  f.sub(0, 0, 99999)
  expect(f.abi.imports.poll!(256, 1, 0, 512)).toBe(-8)
  expect(f.abi.imports.poll!(65528, 1, 0, 512)).toBe(-21)
  expect(f.abi.imports.poll!(256, -1, 0, 512)).toBe(-21)
  expect(f.abi.imports.poll!(256, 1, 0, 65528)).toBe(-21)
  const service = {
    cwd: f.supervisor.cwd.bind(f.supervisor),
    startStatus: f.supervisor.startStatus.bind(f.supervisor),
    waitJob: f.supervisor.waitJob.bind(f.supervisor),
    jobEmpty: f.supervisor.jobEmpty.bind(f.supervisor),
    jobCleanupReady: f.supervisor.jobCleanupReady.bind(f.supervisor),
    wait: f.supervisor.wait.bind(f.supervisor),
    waitid: f.supervisor.waitid.bind(f.supervisor),
    childExited: f.supervisor.childExited.bind(f.supervisor),
    kill: f.supervisor.kill.bind(f.supervisor),
    killJob: f.supervisor.killJob.bind(f.supervisor),
    jobOf: f.supervisor.jobOf.bind(f.supervisor),
    defaultSignal: f.supervisor.defaultSignal.bind(f.supervisor),
    filesystemReady: (_pid: number, request: number) => request === 77 && complete,
  }
  const other = new ProcessABI({
    processIdentity: f.supervisor.get(f.pid)!.processIdentity,
    memory: f.memory,
    descriptors: f.descriptors,
    fs: f.fs,
    pid: f.pid,
    signals: f.signals,
    service,
  })
  f.sub(0, 3, 77)
  expect(other.imports.poll!(256, 1, 0, 512)).toBe(1)
  expect(f.view().getUint32(520, true)).toBe(3)
})

test("signal registration, shared dequeue, ignored delivery and explicit default unwind", () => {
  const f = fixture()
  expect(f.abi.imports.signal!(9, 2)).toBe(-28)
  expect(f.abi.imports.signal!(0, 2)).toBe(-28)
  expect(f.abi.imports.signal!(2, 4)).toBe(-28)
  expect(f.abi.imports.signal!(2, 2)).toBe(0)
  expect(f.abi.imports.signal!(15, 2)).toBe(0)
  f.supervisor.kill(f.pid, 2)
  f.supervisor.kill(f.pid, 15)
  expect(f.abi.imports.interrupted!()).toBe(2)
  expect(f.abi.imports.signal!(0, 0)).toBe(15)
  expect(f.abi.imports.interrupted!()).toBe(0)
  expect(controlLoad(f.signals.interrupt, 0)).toBe(0)
  expect(f.abi.imports.signal!(2, 1)).toBe(0)
  expect(f.abi.imports.signal!(2, 3)).toBe(0)
  expect(f.abi.imports.interrupted!()).toBe(0)
  expect(f.supervisor.get(f.pid)!.result).toBeNull()
  let error: unknown
  try {
    f.abi.imports.default_signal!(15)
  } catch (value) {
    error = value
  }
  expect(error).toBeInstanceOf(ProcessSignalExit)
  expect(f.supervisor.get(f.pid)!.result).toEqual({ kind: "signaled", code: 15, status: 143 })
})

test("restoring default with a pending signal and raising a default signal terminate synchronously", () => {
  const f = fixture()
  f.abi.imports.signal!(2, 2)
  f.supervisor.kill(f.pid, 2)
  expect(() => f.abi.imports.signal!(2, 0)).toThrow(ProcessSignalExit)
  expect(f.supervisor.get(f.pid)!.result!.status).toBe(130)
  const other = fixture()
  expect(() => other.abi.imports.signal!(13, 3)).toThrow(ProcessSignalExit)
  expect(other.supervisor.get(other.pid)!.result!.status).toBe(141)
})

test("guest memory growth does not leave stale IO or poll output views", () => {
  const f: ReturnType<typeof fixture> = fixture({
    wait() {
      f.memory.grow(1)
      f.put("x")
      f.abi.imports.write!(write, 2048, 1)
    },
  })
  const [read, write] = f.pipe()
  f.sub(0, 0, read)
  expect(f.abi.imports.poll!(256, 1, 100, 512)).toBe(1)
  expect(f.view().getBigUint64(512, true)).toBe(1n)
  expect(f.abi.imports.read!(read, 65536, 1)).toBe(1)
  expect(f.bytes()[65536]).toBe(120)
})

test("guest kill authority rejects siblings and foreign jobs while allowing descendants", async () => {
  const f = ownedFixture()
  const first = await f.child(),
    sibling = await f.child()
  const record = f.supervisor.get(first)!
  const child = new ProcessABI({
    processIdentity: record.processIdentity,
    memory: f.memory,
    descriptors: record.image.descriptors,
    fs: f.fs,
    pid: first,
    service: f.supervisor,
    signals: record,
  })
  expect(child.imports.kill!(sibling, 9)).toBe(-63)
  expect(child.imports.kill!(f.pid, 9)).toBe(-63)
  expect(child.imports.kill_job!(f.supervisor.jobOf(sibling), 9)).toBe(-63)
  const descendant = await f.child(0, first)
  expect(child.imports.kill!(descendant, 15)).toBe(0)
  await f.exited(descendant, first)
  expect(f.supervisor.wait(first, descendant)!.status).toBe(143)
  expect(f.supervisor.wait(f.pid, sibling)).toBeNull()
})

test("cold file I/O uses nonblocking hooks and commits only the successful retry", () => {
  let ready = false,
    commits = 0,
    text = ""
  class AsyncFiles extends TestVfs {
    override read(): never {
      throw new Error("blocking file read")
    }
    override write(): never {
      throw new Error("blocking file write")
    }
    override append(): never {
      throw new Error("blocking file append")
    }
    tryRead(_handle: number, chunks: readonly Uint8Array[]): number {
      if (!ready) return -6
      chunks[0]!.set([120])
      return 1
    }
    tryWrite(_handle: number, chunks: readonly Uint8Array[]): number {
      if (!ready) return -6
      commits++
      text = decoder.decode(chunks[0])
      return chunks[0]!.length
    }
    tryAppend(handle: number, chunks: readonly Uint8Array[]) {
      const written = this.tryWrite(handle, chunks)
      return written < 0 ? written : { written, offset: 20 + written }
    }
    ioReadiness() {
      return { readable: ready, writable: ready, hangup: false }
    }
    readiness(id: number) {
      return id === 8 ? { ready } : undefined
    }
  }
  const asyncFiles = new AsyncFiles()
  cleanups.push(() => asyncFiles.close())
  const f = fixture({
    fs: asyncFiles,
    wait() {
      ready = true
    },
  })
  const resource = { kind: "file" as const, handle: 42, append: false }
  const fd = f.descriptors.open(resource, ALL, ALL)
  f.put("first")
  expect(f.abi.imports.write!(fd, 2048, 5)).toBe(-6)
  expect(commits).toBe(0)
  f.sub(0, 0, fd)
  expect(f.abi.imports.poll!(256, 1, 0, 512)).toBe(1)
  expect(commits).toBe(0)
  f.sub(0, 1, fd)
  f.sub(1, 3, 8)
  expect(f.abi.imports.poll!(256, 2, 100, 512)).toBe(2)
  f.put("later")
  expect(f.abi.imports.write!(fd, 2048, 5)).toBe(5)
  expect(text).toBe("later")
  expect(commits).toBe(1)
  expect(f.abi.imports.read!(fd, 4096, 1)).toBe(1)
  expect(f.bytes()[4096]).toBe(120)
  resource.append = true
  expect(f.abi.imports.write!(fd, 2048, 5)).toBe(5)
  expect(commits).toBe(2)
})

test("poll observes remaining handled signals after a wake hint is consumed and unwinds on fatal interrupts", () => {
  const f = fixture()
  const [read] = f.pipe()
  f.sub(0, 0, read)
  f.abi.imports.signal!(2, 2)
  f.abi.imports.signal!(15, 2)
  f.supervisor.kill(f.pid, 2)
  f.supervisor.kill(f.pid, 15)
  expect(f.abi.imports.interrupted!()).toBe(2)
  // Dequeue keeps the WASI hint armed for remaining signals. Generic poll must also
  // observe authoritative pending state if an independent checkpoint consumed that hint.
  expect(controlExchange(f.signals.interrupt, 0, 0)).toBe(15)
  expect(f.abi.imports.poll!(256, 1, -1, 512)).toBe(0)
  expect(f.abi.imports.interrupted!()).toBe(15)
  f.supervisor.kill(f.pid, 9)
  expect(() => f.abi.imports.poll!(256, 1, -1, 512)).toThrow(ProcessSignalExit)
  expect(() => f.abi.imports.interrupted!()).toThrow(ProcessSignalExit)
})

test("local pipe revocation registrations end with the last endpoint reference", () => {
  const f = fixture()
  const [read, write] = f.pipe()
  expect(f.supervisor.get(f.pid)!.revocations.size).toBe(1)
  const duplicate = f.abi.imports.dup!(write)
  f.descriptors.close(read)
  f.descriptors.close(write)
  expect(f.supervisor.get(f.pid)!.revocations.size).toBe(1)
  f.descriptors.close(duplicate)
  expect(f.supervisor.get(f.pid)!.revocations.size).toBe(0)
})

test("ABI never invokes a pipe's potentially blocking preview1 methods", () => {
  const f = fixture()
  const stream: Stream = {
    kind: "pipe",
    read() {
      throw new Error("blocking preview1 read")
    },
    write() {
      throw new Error("blocking preview1 write")
    },
    readiness: () => ({ readable: true, writable: true, hangup: false }),
  }
  const fd = f.descriptors.open(stream, ALL, ALL)
  expect(f.abi.imports.read!(fd, 4096, 1)).toBe(-52)
  expect(f.abi.imports.write!(fd, 2048, 1)).toBe(-52)
})

test("runtime_proc never calls the preview1 terminal's blocking stdin callback", () => {
  const f = fixture()
  let calls = 0
  const wasi = new Wasi({
    args: [],
    env: {},
    fs: f.fs,
    preopens: {},
    stdout() {},
    stderr() {},
    sleep() {},
    stdin() {
      calls++
      throw new Error("BLOCKING_STDIN_INVOKED")
    },
  })
  cleanups.push(() => wasi.descriptors.dispose())
  wasi.start({ exports: { memory: f.memory, _start() {} } } as unknown as WebAssembly.Instance)
  const abi = new ProcessABI({
    processIdentity: f.supervisor.get(f.pid)!.processIdentity,
    memory: f.memory,
    descriptors: wasi.descriptors,
    fs: f.fs,
    pid: f.pid,
    service: f.supervisor,
    signals: f.signals,
  })
  expect(abi.imports.read!(0, 4096, 1)).toBe(-6)
  expect(calls).toBe(0)
  f.put("output")
  expect(abi.imports.write!(1, 2048, 6)).toBe(6)
})

test("blocking terminal stdin does not turn async read-poll-read into a hot loop", () => {
  const f = fixture()
  let calls = 0,
    waits = 0
  const wasi = new Wasi({
    args: [],
    env: {},
    fs: f.fs,
    preopens: {},
    stdout() {},
    stderr() {},
    sleep() {
      throw new Error("preview1 stdin poll changed its existing immediate semantics")
    },
    stdin() {
      calls++
      return new Uint8Array([122])
    },
  })
  cleanups.push(() => wasi.descriptors.dispose())
  wasi.start({ exports: { memory: f.memory, _start() {} } } as unknown as WebAssembly.Instance)
  const functions = (
    wasi as unknown as { functions(): Record<string, (...args: number[]) => number> }
  ).functions()
  f.view().setUint8(8, 1)
  f.view().setUint32(16, 0, true)
  expect(functions.poll_oneoff!(0, 1024, 1, 2048)).toBe(0)
  expect(f.view().getUint32(2048, true)).toBe(1)
  const abi = new ProcessABI({
    processIdentity: f.supervisor.get(f.pid)!.processIdentity,
    memory: f.memory,
    descriptors: wasi.descriptors,
    fs: f.fs,
    pid: f.pid,
    service: f.supervisor,
    signals: f.signals,
    wait() {
      waits++
      f.supervisor.kill(f.pid, 2)
    },
  })
  abi.imports.signal!(2, 2)
  expect(abi.imports.read!(0, 4096, 1)).toBe(-6)
  f.sub(0, 0, 0)
  expect(abi.imports.poll!(256, 1, -1, 512)).toBe(0)
  expect(waits).toBe(1)
  expect(abi.imports.interrupted!()).toBe(2)
  expect(abi.imports.read!(0, 4096, 1)).toBe(-6)
  expect(calls).toBe(0)
  f.view().setUint32(64, 4096, true)
  f.view().setUint32(68, 1, true)
  expect(functions.fd_read!(0, 64, 1, 80)).toBe(0)
  expect(f.view().getUint32(80, true)).toBe(1)
  expect(f.bytes()[4096]).toBe(122)
  expect(calls).toBe(1)
})

test("async terminal EOF remains ready and unsupported hangup does not mask a supported direction", () => {
  const f = fixture()
  const wasi = new Wasi({
    args: [],
    env: {},
    fs: f.fs,
    preopens: {},
    stdout() {},
    stderr() {},
    sleep() {},
  })
  cleanups.push(() => wasi.descriptors.dispose())
  const abi = new ProcessABI({
    processIdentity: f.supervisor.get(f.pid)!.processIdentity,
    memory: f.memory,
    descriptors: wasi.descriptors,
    fs: f.fs,
    pid: f.pid,
    service: f.supervisor,
    signals: f.signals,
    wait() {
      throw new Error("EOF terminal must not wait")
    },
  })
  f.sub(0, 0, 0)
  expect(abi.imports.poll!(256, 1, -1, 512)).toBe(1)
  expect(f.view().getUint32(524, true)).toBe(1)
  expect(abi.imports.read!(0, 4096, 1)).toBe(0)
  const terminal: Stream = {
    kind: "terminal",
    read: () => 0,
    write: () => 0,
    tryWrite: (chunks) => chunks[0]!.length,
    readiness: () => ({ readable: true, writable: true, hangup: true }),
  }
  const fd = wasi.descriptors.open(terminal, ALL, ALL)
  f.sub(0, 0, fd)
  expect(abi.imports.poll!(256, 1, 0, 512)).toBe(0)
  f.sub(0, 1, fd)
  expect(abi.imports.poll!(256, 1, 0, 512)).toBe(1)
  expect(abi.imports.write!(fd, 2048, 1)).toBe(1)
})

test("custom terminal immediate I/O keeps its explicit async readiness contract", () => {
  const f = fixture()
  let ready = false,
    waits = 0
  const stdin: Stream = {
    kind: "terminal",
    read() {
      throw new Error("blocking read entered")
    },
    write: () => 0,
    tryRead(chunks) {
      if (!ready) return -6
      chunks[0]![0] = 120
      ready = false
      return 1
    },
    readiness: () => ({ readable: ready, writable: false, hangup: false }),
  }
  const wasi = new Wasi({
    args: [],
    env: {},
    fs: f.fs,
    preopens: {},
    stdout() {},
    stderr() {},
    sleep() {},
    stdio: { 0: stdin },
  })
  cleanups.push(() => wasi.descriptors.dispose())
  const abi = new ProcessABI({
    processIdentity: f.supervisor.get(f.pid)!.processIdentity,
    memory: f.memory,
    descriptors: wasi.descriptors,
    fs: f.fs,
    pid: f.pid,
    service: f.supervisor,
    signals: f.signals,
    wait() {
      waits++
      ready = true
    },
  })
  expect(abi.imports.read!(0, 4096, 1)).toBe(-6)
  f.sub(0, 0, 0)
  expect(abi.imports.poll!(256, 1, -1, 512)).toBe(1)
  expect(waits).toBe(1)
  expect(abi.imports.read!(0, 4096, 1)).toBe(1)
  expect(f.bytes()[4096]).toBe(120)
})

test("spawn rejects unrepresentable fd bindings and high valid fd allocation stays positive and resolvable", async () => {
  const endpoint = (): Stream => ({
    kind: "pipe",
    read: () => 0,
    write: () => 0,
    readiness: () => ({ readable: true, writable: true, hangup: false }),
  })
  const f = await threadedFixture({ createPipe: () => [endpoint(), endpoint()] })
  const fd = f.descriptors.open({ kind: "directory", handle: 42 }, ALL, ALL)
  expect(f.spawn([{ child: 0xffffffff, parent: fd }])).toBe(-28)
  f.descriptors.inherit(0x7fffffff, f.descriptors.get(fd)!)
  const guest = new WebAssembly.Instance(guestModule(), {
    env: { memory: f.memory },
    runtime_proc: f.abi.imports,
  })
  const dup = guest.exports.dup as (fd: number) => number
  const duplicate = dup(fd)
  expect(duplicate).toBeGreaterThanOrEqual(0)
  expect(duplicate).toBeLessThanOrEqual(0x7fffffff)
  expect(f.descriptors.get(duplicate)).toBeDefined()
  const [read, write] = f.pipe()
  expect(f.descriptors.get(read)!.resource.kind).toBe("pipe")
  expect(f.descriptors.get(write)!.resource.kind).toBe("pipe")
  expect(read).not.toBe(write)
  expect(f.descriptors.get(fd)!.resource.kind).toBe("directory")
})

test("the wait hook receives the sequence captured before a racing ready publication", () => {
  const wake = new Int32Array(new SharedArrayBuffer(4))
  let ready = false
  const f = fixture({
    wake,
    wait(milliseconds, word, expected) {
      ready = true
      Atomics.add(wake, 0, 1)
      Atomics.notify(wake, 0)
      expect(word).toBe(wake)
      expect(expected).toBe(0)
      expect(controlWait(word, 0, expected, milliseconds)).toBe("not-equal")
    },
  })
  const stream: Stream = {
    kind: "pipe",
    notification: wake,
    read: () => 0,
    write: () => 0,
    readiness: () => ({ readable: ready, writable: false, hangup: false }),
  }
  f.sub(0, 0, f.descriptors.open(stream, ALL, ALL))
  expect(f.abi.imports.poll!(256, 1, -1, 512)).toBe(1)
})

/**
 * The table's first record, the fixture's root, reads its `requestedSignal` through a getter, so
 * a test can act at the supervisor's own read of that field.
 */
class ObservedSignalTable extends ProcessTable {
  onRequestedSignal: ((requestedSignal: ProcessRecord["requestedSignal"]) => void) | undefined
  private observed = false
  override insert(record: ProcessRecord, admitted?: boolean): void {
    if (this.observed) return super.insert(record, admitted)
    this.observed = true
    const { requestedSignal } = record
    const observe = () => this.onRequestedSignal?.(requestedSignal)
    super.insert(
      {
        ...record,
        get requestedSignal() {
          observe()
          return requestedSignal
        },
      },
      admitted,
    )
  }
}

function holdSignalHintsUntilPollCapture(
  table: ObservedSignalTable,
  signals: ReturnType<typeof fixture>["signals"],
  captured: Int32Array,
): () => void {
  let paused = false
  table.onRequestedSignal = (requestedSignal) => {
    if (paused || (controlLoad(signals.signalState, 2) & SIGNAL_PENDING) === 0) return
    paused = true
    expect(controlLoad(requestedSignal, 0)).toBe(0)
    expect(controlLoad(signals.interrupt, 0)).toBe(0)
    // Pause the real publisher after pending is visible but before its hint writes.
    // This separate acknowledgement never wakes the poll's common-wake word.
    controlWait(captured, 0, 0, 1000)
    expect(controlLoad(captured, 0)).toBe(1)
  }
  return () => {
    table.onRequestedSignal = undefined
  }
}

for (const mode of ["signal", "signal-before-hint", "child"] as const) {
  test(`native worker poll wakes for a ${mode} change without any common-wake notification`, async () => {
    const table = new ObservedSignalTable()
    const f = fixture({}, table),
      wake = new Int32Array(new SharedArrayBuffer(4))
    f.abi.imports.signal!(2, 2)
    // The worker's service reads only the child's outcome word. The test publishes it as the
    // supervisor's exit claims a child's word: without notifying the guest's wake.
    const child = f.pid + 1,
      childOutcome = outcomeWord()
    const captured =
      mode === "signal-before-hint" ? new Int32Array(new SharedArrayBuffer(4)) : undefined
    const worker = new Worker(new URL("./fixtures/process-abi-poll-guest.ts", import.meta.url), {
      workerData: {
        mode: mode === "child" ? "child" : "signal",
        captured,
        pid: f.pid,
        child,
        childOutcome,
        wake,
        signals: {
          signalState: f.signals.signalState,
          interrupt: f.signals.interrupt,
          requestedSignal: f.signals.requestedSignal,
          outcome: f.signals.outcome,
        },
      },
    })
    const restore = captured
      ? holdSignalHintsUntilPollCapture(table, f.signals, captured)
      : () => {}
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const result = await new Promise<Record<string, unknown>>((resolve, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`poll missed ${mode} publication on an independent source`))
          // Release a regressed unbounded waiter before teardown; do not mistake this for success.
          Atomics.add(wake, 0, 1)
          Atomics.notify(wake, 0)
        }, 1000)
        worker.once("error", reject)
        worker.once("exit", (code) => {
          if (code !== 0) reject(new Error(`native poll worker exited ${code}`))
        })
        let published = false
        worker.on("message", (message) => {
          if (message.phase === "waiting") {
            if (published) return
            published = true
            if (mode !== "child") f.supervisor.kill(f.pid, 2)
            else claimOutcome(childOutcome, { kind: ProcessExitKind.EXITED, code: 23 })
          } else resolve(message)
        })
      })
      expect(result).toEqual(
        mode !== "child"
          ? { phase: "done", ready: 0, pending: true, code: 0 }
          : { phase: "done", ready: 1, pending: false, code: 23 },
      )
      // The synchronous publisher has finished now; the worker's earlier snapshot may precede it.
      expect(controlLoad(f.signals.interrupt, 0)).toBe(mode === "child" ? 0 : 2)
      expect(signalPending(f.signals)).toBe(mode !== "child")
      expect(controlLoad(wake, 0)).toBe(0)
    } finally {
      clearTimeout(timer)
      restore()
      await worker.terminate()
    }
  })
}

function guestModule(): WebAssembly.Module {
  // Import/re-export the ABI through a real WASM boundary, plus the same linear memory.
  const functionImports = [
    ["read", 0],
    ["write", 0],
    ["poll", 1],
    ["dup", 2],
    ["getpid", 3],
  ] as const
  const text = (value: string) => Array.from(encoder.encode(value))
  const str = (value: string) => [text(value).length].concat(text(value))
  const section = (id: number, payload: number[]) => [id, payload.length].concat(payload)
  const type = [
    4, 0x60, 3, 0x7f, 0x7f, 0x7f, 1, 0x7f, 0x60, 4, 0x7f, 0x7f, 0x7f, 0x7f, 1, 0x7f, 0x60, 1, 0x7f,
    1, 0x7f, 0x60, 0, 1, 0x7f,
  ]
  const imports = [6].concat(
    str("env"),
    str("memory"),
    [2, 0, 1],
    functionImports.flatMap(([name, typeIndex]) =>
      str("runtime_proc").concat(str(name), [0, typeIndex]),
    ),
  )
  const exports = [5].concat(
    functionImports.flatMap(([name], index) => str(name).concat([0, index === 3 ? 5 : index])),
  )
  // dup goes through a defined WASM function so its host result crosses the actual i32 boundary.
  const functions = [1, 2],
    code = [1, 6, 0, 0x20, 0, 0x10, 3, 0x0b]
  const binary = new Uint8Array(
    [0, 97, 115, 109, 1, 0, 0, 0].concat(
      section(1, type),
      section(2, imports),
      section(3, functions),
      section(7, exports),
      section(10, code),
    ),
  )
  return new WebAssembly.Module(binary)
}

test("async-style WASM guest imports return synchronously and block only in poll", () => {
  const f = fixture()
  const guest = new WebAssembly.Instance(guestModule(), {
    env: { memory: f.memory },
    runtime_proc: f.abi.imports,
  })
  const funcs = guest.exports as Record<string, (...args: number[]) => number>
  const [read, write] = f.pipe()
  expect(funcs.read!(read, 4096, 1)).toBe(-6)
  f.put("x")
  expect(funcs.write!(write, 2048, 1)).toBe(1)
  f.sub(0, 0, read)
  expect(funcs.poll!(256, 1, 0, 512)).toBe(1)
  expect(f.waits()).toBe(0)
})

test("a worker-hosted WASM guest returns EAGAIN before poll blocks and wakes on a pipe publish", async () => {
  const f = fixture(),
    [read, write] = f.pipe()
  const endpoint = f.descriptors.get(read)!.resource as Stream & { handle(): PipeEndpointHandle }
  const worker = new Worker(new URL("./fixtures/process-abi-guest.ts", import.meta.url), {
    workerData: {
      endpoint: endpoint.handle(),
      module: guestModule(),
      pid: f.pid,
      signals: {
        interrupt: f.signals.interrupt,
        requestedSignal: f.signals.requestedSignal,
        signalState: f.signals.signalState,
        outcome: f.signals.outcome,
      },
    },
  })
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const result = await new Promise<Record<string, unknown>>((resolve, reject) => {
      timer = setTimeout(() => reject(new Error("worker guest poll did not wake")), 5000)
      worker.once("error", reject)
      worker.once("exit", (code) => {
        if (code !== 0) reject(new Error(`worker exited ${code}`))
      })
      worker.on("message", (message) => {
        if (message.phase === "before-poll") {
          if (message.read !== -6)
            reject(new Error("guest read blocked or failed to report EAGAIN"))
        } else if (message.phase === "blocked") {
          f.put("x")
          if (f.abi.imports.write!(write, 2048, 1) !== 1)
            reject(new Error("parent pipe publish failed"))
        } else resolve(message)
      })
    })
    expect(result).toEqual({
      phase: "done",
      pid: f.pid,
      ready: 1,
      count: 1,
      byte: 120,
      userdata: 77n,
    })
  } finally {
    clearTimeout(timer)
    await worker.terminate()
  }
})

test("repeated child readiness polling does not collect the later consuming wait", async () => {
  const f = ownedFixture(),
    pid = await f.child()
  f.sub(0, 2, pid)
  expect(f.abi.imports.poll!(256, 1, 0, 512)).toBe(0)
  f.supervisor.exit(pid, 37)
  await f.exited(pid)
  for (let repeat = 0; repeat < 3; repeat++) {
    expect(f.abi.imports.poll!(256, 1, 0, 512)).toBe(1)
    expect(f.supervisor.get(pid)).toBeDefined()
    expect(f.supervisor.childExited(f.pid, pid)).toBe(true)
  }
  expect(f.abi.imports.waitid!(1, pid, 5, 64)).toBe(0)
  expect(f.view().getInt32(64, true)).toBe(pid)
  expect(f.view().getInt32(72, true)).toBe(37)
  expect(f.abi.imports.waitid!(1, pid, 5, 64)).toBe(-12)
  expect(f.abi.imports.poll!(256, 1, 0, 512)).toBe(-12)
})

function openRegistrationStream(
  descriptors: DescriptorTable,
  registerWake: WakeRegisteringStream["registerWake"],
  notification?: Int32Array,
): number {
  return openWakeStream(descriptors, {
    kind: "pipe",
    notification,
    read: () => 0,
    write: () => 0,
    readiness: () => ({ readable: false, writable: false, hangup: false }),
    registerWake,
  })
}

test("public poll registration validates inputs, reports coverage and releases in reverse once", () => {
  const wake = new Int32Array(new SharedArrayBuffer(4))
  const f = fixture({ wake })
  const log: string[] = []
  const first = openRegistrationStream(
    f.descriptors,
    () => {
      log.push("register:first")
      return () => log.push("release:first")
    },
    wake,
  )
  const second = openRegistrationStream(
    f.descriptors,
    () => {
      log.push("register:second")
      return () => log.push("release:second")
    },
    wake,
  )
  const registration = f.abi.registerPoll([
    { kind: 0, id: first },
    { kind: 0, id: second },
  ])
  expect(registration.wake).toBe(wake)
  // The public boundary keeps the existing conservative process coverage: a
  // per-stream registration is retained, but only a directory/common-wake set
  // is declared fully covered.
  expect(registration.covered).toBe(false)
  expect(log).toEqual(["register:first", "register:second"])
  registration.dispose()
  registration.dispose()
  expect(log).toEqual(["register:first", "register:second", "release:second", "release:first"])
})

test("public poll registration unwinds partial registration and preserves the first error", () => {
  const wake = new Int32Array(new SharedArrayBuffer(4))
  const f = fixture({ wake })
  const log: string[] = []
  const first = openRegistrationStream(
    f.descriptors,
    () => {
      log.push("register:first")
      return () => log.push("release:first")
    },
    wake,
  )
  const second = openRegistrationStream(f.descriptors, () => {
    throw new Error("registration failed")
  })
  expect(() =>
    f.abi.registerPoll([
      { kind: 0, id: first },
      { kind: 0, id: second },
    ]),
  ).toThrow("registration failed")
  expect(log).toEqual(["register:first", "release:first"])
  expect(() => f.abi.registerPoll([{ kind: 7, id: first }])).toThrow()
  expect(() => f.abi.registerPoll([{ kind: 0, id: -1 }])).toThrow()
})

test("public poll disposal continues after cleanup errors and remains idempotent", () => {
  const wake = new Int32Array(new SharedArrayBuffer(4))
  const f = fixture({ wake })
  const log: string[] = []
  const first = openRegistrationStream(
    f.descriptors,
    () => {
      log.push("register:first")
      return () => {
        log.push("release:first")
        throw new Error("first cleanup failed")
      }
    },
    wake,
  )
  const second = openRegistrationStream(
    f.descriptors,
    () => {
      log.push("register:second")
      return () => log.push("release:second")
    },
    wake,
  )
  const registration = f.abi.registerPoll([
    { kind: 0, id: first },
    { kind: 0, id: second },
  ])
  expect(() => registration.dispose()).toThrow("first cleanup failed")
  expect(log).toEqual(["register:first", "register:second", "release:second", "release:first"])
  expect(() => registration.dispose()).not.toThrow()
})

test("shared poll registration never retains guest-local callbacks and leaves uncovered sources explicit", () => {
  const wake = new Int32Array(new SharedArrayBuffer(4))
  const f = fixture({ wake })
  let registrations = 0
  const fd = openRegistrationStream(
    f.descriptors,
    () => {
      registrations++
      return () => {
        registrations--
      }
    },
    wake,
  )
  for (const kind of [0, 3, 6]) {
    const registration = f.abi.registerPoll([{ kind, id: fd }], "shared")
    expect(registration.covered).toBe(false)
    expect(registration.wake).toBe(wake)
    registration.dispose()
    registration.dispose()
  }
  expect(registrations).toBe(0)
})

test("exec validates the request and span before staging and shares spawn_error(0)", async () => {
  const { EXEC_COMPLETION_BYTES, publishExecCompletion } = await import("../proc/exec.js")
  const f = fixture()
  const completion = new SharedArrayBuffer(EXEC_COMPLETION_BYTES)
  let staged = 0
  const service = Object.assign(f.supervisor, {
    exec() {
      staged++
      return completion
    },
  })
  const abi = new ProcessABI({
    processIdentity: f.supervisor.get(f.pid)!.processIdentity,
    memory: f.memory,
    descriptors: f.descriptors,
    fs: f.fs,
    pid: f.pid,
    service,
    signals: f.signals,
    wake: new Int32Array(new SharedArrayBuffer(4)),
  })
  const spec = { executable: "fixture", argv: [], env: {}, cwd: "/", fds: [] }
  for (const forbidden of [{ job: 0 }, { jobLifetime: null }, { worker: {} }]) {
    const length = f.put(JSON.stringify({ ...spec, ...forbidden }))
    expect(abi.imports.exec!(2048, length)).toBe(-28)
  }
  expect(abi.imports.exec!(65536, 1)).toBe(-21)
  expect(abi.imports.exec!(NaN, 0)).toBe(-28)
  expect(staged).toBe(0)
  publishExecCompletion(completion, -44, new Error("missing replacement"))
  const length = f.put(JSON.stringify(spec))
  expect(abi.imports.exec!(2048, length)).toBe(-44)
  expect(staged).toBe(1)
  const diagnosticLength = abi.imports.spawn_error!(0, 4096, 2048)
  expect(decoder.decode(f.bytes().subarray(4096, 4096 + diagnosticLength))).toContain(
    "missing replacement",
  )
})

test("exec needs the service capability, common wake and revocation registration before staging", () => {
  const f = fixture()
  const length = f.put(
    JSON.stringify({ executable: "fixture", argv: [], env: {}, cwd: "/", fds: [] }),
  )
  expect(f.abi.imports.exec!(2048, length)).toBe(-52)
  let staged = 0
  const service = Object.assign(f.supervisor, {
    exec() {
      staged++
      throw new Error("must not stage")
    },
  })
  const abi = new ProcessABI({
    processIdentity: f.supervisor.get(f.pid)!.processIdentity,
    memory: f.memory,
    descriptors: f.descriptors,
    fs: f.fs,
    pid: f.pid,
    service,
    signals: f.signals,
  })
  expect(abi.imports.exec!(2048, length)).toBe(-58)
  expect(staged).toBe(0)
})

test("successful exec waits on the common wake and unwinds as execution control flow", async () => {
  const { EXEC_COMPLETION_BYTES, publishExecCompletion, ProcessReplaced } =
    await import("../proc/exec.js")
  const f = fixture()
  const completion = new SharedArrayBuffer(EXEC_COMPLETION_BYTES)
  const wake = new Int32Array(new SharedArrayBuffer(4))
  const service = Object.assign(f.supervisor, {
    exec() {
      return completion
    },
  })
  let waits = 0
  const abi = new ProcessABI({
    processIdentity: f.supervisor.get(f.pid)!.processIdentity,
    memory: f.memory,
    descriptors: f.descriptors,
    fs: f.fs,
    pid: f.pid,
    service,
    signals: f.signals,
    wake,
    wait(milliseconds, word, expected) {
      expect(milliseconds).toBe(Infinity)
      expect(word).toBe(wake)
      expect(expected).toBe(Atomics.load(wake, 0))
      waits++
      publishExecCompletion(completion, 0)
      Atomics.add(wake, 0, 1)
      Atomics.notify(wake, 0)
    },
  })
  const length = f.put(
    JSON.stringify({ executable: "fixture", argv: [], env: {}, cwd: "/", fds: [] }),
  )
  expect(() => abi.imports.exec!(2048, length)).toThrow(ProcessReplaced)
  expect(waits).toBe(1)
})

test("fatal cancellation wins over an exec completion published while the import waits", async () => {
  const { EXEC_COMPLETION_BYTES, publishExecCompletion } = await import("../proc/exec.js")
  const f = fixture()
  const completion = new SharedArrayBuffer(EXEC_COMPLETION_BYTES)
  const service = Object.assign(f.supervisor, {
    exec() {
      return completion
    },
  })
  const abi = new ProcessABI({
    processIdentity: f.supervisor.get(f.pid)!.processIdentity,
    memory: f.memory,
    descriptors: f.descriptors,
    fs: f.fs,
    pid: f.pid,
    service,
    signals: f.signals,
    wake: new Int32Array(new SharedArrayBuffer(4)),
    wait() {
      publishExecCompletion(completion, 0)
      f.supervisor.kill(f.pid, 9)
    },
  })
  const length = f.put(
    JSON.stringify({ executable: "fixture", argv: [], env: {}, cwd: "/", fds: [] }),
  )
  expect(() => abi.imports.exec!(2048, length)).toThrow(ProcessSignalExit)
})

test("fatal cancellation during exec staging unwinds instead of returning its staging errno", () => {
  const f = fixture()
  const service = Object.assign(f.supervisor, {
    exec(): SharedArrayBuffer {
      f.supervisor.kill(f.pid, 9)
      throw new Error("staging cancelled")
    },
  })
  const abi = new ProcessABI({
    processIdentity: f.supervisor.get(f.pid)!.processIdentity,
    memory: f.memory,
    descriptors: f.descriptors,
    fs: f.fs,
    pid: f.pid,
    service,
    signals: f.signals,
    wake: new Int32Array(new SharedArrayBuffer(4)),
  })
  const length = f.put(
    JSON.stringify({ executable: "fixture", argv: [], env: {}, cwd: "/", fds: [] }),
  )
  expect(() => abi.imports.exec!(2048, length)).toThrow(ProcessSignalExit)
})

test("filesystem poll wakes never bypass a zero-time or expired deadline", () => {
  const f = fixture()
  const fsSignal = new Int32Array(new SharedArrayBuffer(4))
  let now = 100
  let readinessScans = 0
  let waits = 0
  const fs = Object.assign(f.fs, {
    signal: fsSignal,
    readiness() {
      readinessScans++
      // Simulate continuous unrelated filesystem signal bumps during readiness scans.
      Atomics.add(fsSignal, 0, 1)
      return { ready: false }
    },
  })
  const abi = new ProcessABI({
    processIdentity: f.supervisor.get(f.pid)!.processIdentity,
    memory: f.memory,
    descriptors: f.descriptors,
    fs,
    pid: f.pid,
    service: f.supervisor,
    signals: f.signals,
    wake: new Int32Array(new SharedArrayBuffer(4)),
    now: () => now,
    wait() {
      waits++
      now += 10
    },
  })
  f.sub(0, 3, 1)
  // Zero-time poll must scan once and return 0 without spinning on fsSignal bumps.
  expect(abi.imports.poll!(256, 1, 0, 512)).toBe(0)
  expect(readinessScans).toBe(1)
  expect(waits).toBe(0)

  // Finite poll must terminate once clock passes deadline even under continuous fsSignal bumps.
  readinessScans = 0
  const abiFinite = new ProcessABI({
    processIdentity: f.supervisor.get(f.pid)!.processIdentity,
    memory: f.memory,
    descriptors: f.descriptors,
    fs,
    pid: f.pid,
    service: f.supervisor,
    signals: f.signals,
    wake: new Int32Array(new SharedArrayBuffer(4)),
    now: () => {
      now += 5
      return now
    },
    wait() {
      waits++
    },
  })
  expect(abiFinite.imports.poll!(256, 1, 10, 512)).toBe(0)
  expect(readinessScans).toBeLessThanOrEqual(4)
})

test("poll parks on fs.signal only for pure fs waits and keeps mixed or service-backed polls on process wake", () => {
  const f = fixture()
  const fsSignal = new Int32Array(new SharedArrayBuffer(4))
  const processWake = new Int32Array(new SharedArrayBuffer(4))
  let fileReady = false
  let serviceFsReady = false
  const waitWords: string[] = []
  const fs = Object.assign(f.fs, {
    signal: fsSignal,
    ioReadiness: () => ({ readable: fileReady, writable: false, hangup: false }),
    ioPending: () => !fileReady,
  })
  const fileFd = f.descriptors.open({ kind: "file", handle: 1, append: false }, ALL, ALL)
  expect(f.abi.imports.pipe!(32)).toBe(0)
  const pipeReader = f.view().getUint32(32, true)

  const makeAbi = (withServiceFs: boolean) =>
    new ProcessABI({
      processIdentity: f.supervisor.get(f.pid)!.processIdentity,
      memory: f.memory,
      descriptors: f.descriptors,
      fs,
      pid: f.pid,
      service: withServiceFs
        ? Object.assign(Object.create(f.supervisor), {
            filesystemReady: () => serviceFsReady,
          })
        : f.supervisor,
      signals: f.signals,
      wake: processWake,
      wait(_ms, word) {
        let source = "other"
        if (word === fsSignal) source = "fs.signal"
        else if (word === processWake) source = "process.wake"
        waitWords.push(source)
        fileReady = true
        serviceFsReady = true
      },
    })

  // 1. Pure pending file subscription waits directly on fs.signal.
  fileReady = false
  waitWords.length = 0
  f.sub(0, 0, fileFd)
  expect(makeAbi(false).imports.poll!(256, 1, 100, 512)).toBe(1)
  expect(waitWords).toEqual(["fs.signal"])

  // 2. Mixed [pipe, file] subscription waits on processWake so pipe/signal wakes are not delayed.
  fileReady = false
  waitWords.length = 0
  f.sub(0, 0, pipeReader)
  f.sub(1, 0, fileFd)
  expect(makeAbi(false).imports.poll!(256, 2, 100, 512)).toBe(1)
  expect(waitWords).toEqual(["process.wake"])

  // 3. Kind-3 subscription backed by service.filesystemReady waits on processWake, not fs.signal.
  serviceFsReady = false
  waitWords.length = 0
  f.sub(0, 3, 9)
  expect(makeAbi(true).imports.poll!(256, 1, 100, 512)).toBe(1)
  expect(waitWords).toEqual(["process.wake"])
})

test("VFS file I/O advances the kernel cursor on sequential write and read", () => {
  const connection = createTestVfsConnection()
  const client = new VfsRuntimeClient(connection.client)
  cleanups.push(() => {
    client.dispose()
    connection.dispose()
  })
  client.writeFile("/f.txt", encoder.encode("seed"))
  const resolved = client.resolve(client.preopen("/"), "f.txt")
  if (typeof resolved === "number" || resolved.node === undefined) throw new Error("resolve failed")
  client.retain(resolved.node)
  const resource = { kind: "file" as const, handle: resolved.node, append: false }
  const f = fixture({ fs: client })
  const fd = f.descriptors.open(resource, ALL, ALL)
  f.bytes().set(encoder.encode("LIVE"), 1024)
  expect(f.abi.imports.write!(fd, 1024, 4)).toBe(4)
  expect(client.seek(resolved.node, 0n, "current")).toBe(4n)
  client.seek(resolved.node, 0n, "set")
  expect(f.abi.imports.read!(fd, 1024, 4)).toBe(4)
  expect(decoder.decode(f.bytes().subarray(1024, 1028))).toBe("LIVE")
  expect(client.seek(resolved.node, 0n, "current")).toBe(4n)
})

test("pipe2 and fd_dup set close-on-exec atomically; dup and dup2 clear it", () => {
  const f = fixture()
  const cloexec = (fd: number) => f.abi.imports.fd_cloexec!(fd, 2)
  expect(f.abi.imports.pipe2!(32, 1)).toBe(0)
  const reader = f.view().getUint32(32, true)
  const writer = f.view().getUint32(36, true)
  expect([cloexec(reader), cloexec(writer)]).toEqual([1, 1])
  expect(f.abi.imports.pipe2!(32, 2)).toBe(-28)
  const [plain] = f.pipe()
  expect(cloexec(plain)).toBe(0)

  // F_DUPFD_CLOEXEC picks the lowest free descriptor at or above the minimum.
  const high = f.abi.imports.fd_dup!(plain, 40, 1)
  expect(high).toBe(40)
  expect(cloexec(high)).toBe(1)
  expect(f.abi.imports.fd_dup!(plain, 40, 0)).toBe(41)
  expect(cloexec(41)).toBe(0)
  // dup of a close-on-exec descriptor clears the flag on the new binding only.
  const copy = f.abi.imports.dup!(reader)
  expect(cloexec(copy)).toBe(0)
  expect(cloexec(reader)).toBe(1)

  // dup2 onto an open descriptor replaces it and clears the flag; dup3 can set it.
  expect(f.abi.imports.fd_dup!(plain, high, 2)).toBe(high)
  expect(f.descriptors.get(high)!.description).toBe(f.descriptors.get(plain)!.description)
  expect(cloexec(high)).toBe(0)
  expect(f.abi.imports.fd_dup!(writer, high, 3)).toBe(high)
  expect(f.descriptors.get(high)!.resource).toBe(f.descriptors.get(writer)!.resource)
  expect(cloexec(high)).toBe(1)
  // Same-number dup3 is EINVAL and leaves the flag; libc handles dup2(fd, fd) itself.
  expect(f.abi.imports.fd_dup!(high, high, 2)).toBe(-28)
  expect(cloexec(high)).toBe(1)
  expect(f.abi.imports.fd_dup!(999, 3, 2)).toBe(-8)
  expect(f.abi.imports.fd_dup!(plain, 0x80000000, 2)).toBe(-8)
  expect(f.abi.imports.fd_dup!(plain, 0x80000000, 0)).toBe(-28)
  expect(f.abi.imports.fd_dup!(plain, 3, 4)).toBe(-28)
  // A valid minimum with no free descriptor at or above it is EMFILE, not ENOMEM.
  expect(f.abi.imports.fd_dup!(plain, 0x7fffffff, 0)).toBe(0x7fffffff)
  expect(f.abi.imports.fd_dup!(plain, 0x7fffffff, 0)).toBe(-33)
  expect(f.abi.imports.fd_dup!(plain, 0x7fffffff, 1)).toBe(-33)

  expect(f.abi.imports.fd_cloexec!(plain, 1)).toBe(0)
  expect(cloexec(plain)).toBe(1)
  expect(f.abi.imports.fd_cloexec!(plain, 0)).toBe(0)
  expect(cloexec(plain)).toBe(0)
  expect(f.abi.imports.fd_cloexec!(plain, 3)).toBe(-28)
  expect(f.abi.imports.fd_cloexec!(999, 2)).toBe(-8)
})

test("spawn asks the owner only for bindings whose parent descriptor is not close-on-exec", () => {
  // The filter runs in the guest's ABI before any owner is asked, so a recording requester sees
  // exactly the request the owner would receive.
  const requested: SpawnRequest[] = []
  const refusal = new ProcessError(ProcessErrno.AGAIN, "recorded")
  const f = fixture({
    requestSpawn: (_parentPid, request) => {
      requested.push(request)
      throw refusal
    },
  })
  expect(f.abi.imports.pipe2!(32, 1)).toBe(0)
  const reader = f.view().getUint32(32, true)
  const writer = f.view().getUint32(36, true)
  const [plain] = f.pipe()
  const flagged = f.abi.imports.fd_dup!(plain, 20, 1)
  expect(
    f.spawn([
      { child: 3, parent: reader },
      { child: 4, parent: writer },
      { child: 5, parent: plain },
      { child: 6, parent: flagged },
    ]),
  ).toBe(-ProcessErrno.AGAIN)
  expect(requested.map((request) => request.fds)).toEqual([[{ child: 5, parent: plain }]])
  // The parent keeps its own flagged descriptors.
  expect(f.abi.imports.fd_cloexec!(reader, 2)).toBe(1)
  expect(f.abi.imports.fd_cloexec!(flagged, 2)).toBe(1)
})
