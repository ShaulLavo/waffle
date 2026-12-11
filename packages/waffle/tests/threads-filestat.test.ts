import { expect, test } from "bun:test"
import { admitProcessObservation } from "../proc/observation.ts"
import { outcomeWord, readOutcome, serializeOutcome } from "../proc/outcome.ts"
import { createSyntheticFile } from "../core/devices.ts"
import { RIGHTS_ALL } from "../core/rights.ts"
import { SyntheticFile, syntheticFileInode } from "../core/synthetic-files.ts"
import { compileThreadGuest } from "../thread/guest-module.ts"
import { THREAD_LANE_BYTES } from "../thread/lane.ts"
import type { GuestFixtureEvent, GuestFixtureRequest } from "./threads-guest-worker.ts"
import { call, guestModule, i32, store } from "./threads-guest-module.ts"
import { fixtureLaneOwner, serviceFixture } from "./threads-service-fixture.ts"

// Preview 1 fd_filestat_get on the supervised thread route: a regular file, a preopen and a devfs
// device report their inodes, a pipe reports a stream with no inode, and a synthetic `/etc` file
// reports its read-only regular file, through the real thread service. Each record matches what
// the main thread's fd_filestat_get reports.
const imports = [{ name: "fd_filestat_get", params: [0x7f, 0x7f] }]
const ERRNO = 64
const RECORD = 1024

const HOSTS_TEXT = "127.0.0.1 localhost\n"

test("a thread's filestat reports a file, a preopen, a device, a pipe and a synthetic file", async () => {
  const fixture = await serviceFixture()
  const root = fixture.client.preopen("/")
  const directory = fixture.descriptors.open(
    { kind: "directory", handle: root },
    RIGHTS_ALL,
    RIGHTS_ALL,
  )
  const zero = fixture.client.resolve(root, "dev/zero")
  if (typeof zero === "number" || zero.node === undefined) throw new Error("dev/zero is missing")
  const zeroHandle = fixture.client.retain(zero.node)
  const device = fixture.descriptors.open(
    { kind: "file", handle: zeroHandle, append: false },
    RIGHTS_ALL,
    RIGHTS_ALL,
    () => fixture.client.release(zeroHandle),
  )
  const synthetic = fixture.descriptors.open(
    createSyntheticFile(SyntheticFile.HOSTS, HOSTS_TEXT),
    RIGHTS_ALL,
    RIGHTS_ALL,
  )
  const channel = new MessageChannel()
  const reply = new SharedArrayBuffer(THREAD_LANE_BYTES)
  const thread = { directory: "test", pid: 1, tid: 1 }
  const outcome = outcomeWord()
  const worker = new Worker(new URL("./threads-guest-worker.ts", import.meta.url).href)
  const idle = Promise.withResolvers<void>()
  const failures: unknown[] = []
  const owner = fixtureLaneOwner(fixture, {
    thread,
    port: channel.port1,
    reply,
    outcome,
    idle,
    failures,
  })
  const deadline = setTimeout(() => idle.reject(new Error("filestat guest did not idle")), 5000)
  worker.onmessage = ({ data }: MessageEvent<GuestFixtureEvent>) => {
    if (data.kind === "ready") worker.postMessage({ kind: "enter" })
    if (data.kind === "host-idle") idle.resolve()
  }
  worker.onerror = (error) => idle.reject(new Error(error.message))
  // Record i lives at RECORD + 64 * i; its call's errno at ERRNO + 4 * i.
  const fds = [fixture.fd, directory, fixture.writerFd, device, synthetic]
  const body = fds.flatMap((fd, slot) =>
    store(ERRNO + 4 * slot, i32(fd).concat(i32(RECORD + 64 * slot), call(0))),
  )
  try {
    const bytes = new Uint8Array(fixture.memory.buffer)
    bytes.fill(0xff, RECORD, RECORD + 64 * fds.length)
    const module = await compileThreadGuest(guestModule({ imports, initial: body }))
    const request: GuestFixtureRequest = {
      thread,
      module,
      memory: fixture.memory,
      entry: { kind: "initial" },
      observation: admitProcessObservation(1, outcome),
      outcome: serializeOutcome(outcome),
      signal: new SharedArrayBuffer(4),
      waits: new SharedArrayBuffer(12),
      lane: { port: channel.port2, reply },
      args: [],
      env: {},
      poison: "ready",
    }
    worker.postMessage(request, [channel.port2])
    await idle.promise
    expect(failures).toEqual([])
    expect(readOutcome(outcome)).toMatchObject({ kind: "exited", code: 0 })
    const view = new DataView(fixture.memory.buffer)
    expect(Array.from(fds, (_, slot) => view.getUint32(ERRNO + 4 * slot, true))).toEqual([
      0, 0, 0, 0, 0,
    ])
    const record = (slot: number) => {
      const at = RECORD + 64 * slot
      return {
        ino: view.getBigUint64(at + 8, true),
        filetype: view.getUint8(at + 16),
        padding: Array.from(bytes.subarray(at + 17, at + 24)),
        nlink: view.getBigUint64(at + 24, true),
        size: view.getBigUint64(at + 32, true),
      }
    }
    const file = fixture.client.stat(fixture.resource.handle)
    const padding = [0, 0, 0, 0, 0, 0, 0]
    expect(record(0)).toEqual({
      ino: BigInt(file.ino),
      filetype: 4,
      padding,
      nlink: BigInt(file.nlink),
      size: BigInt(file.size),
    })
    const preopen = fixture.client.stat(root)
    expect(record(1)).toMatchObject({ ino: BigInt(preopen.ino), filetype: 3, padding })
    // A pipe has no inode: Preview 1's unknown filetype and one link.
    expect(record(2)).toEqual({ ino: 0n, filetype: 0, padding, nlink: 1n, size: 0n })
    // A devfs device is a character device, as Linux and the main thread's fstat report it.
    const zeroStat = fixture.client.stat(zeroHandle)
    expect(record(3)).toMatchObject({ ino: BigInt(zeroStat.ino), filetype: 2, padding })
    // A synthetic `/etc` file is a regular file of its text's size, with its published inode.
    expect(record(4)).toEqual({
      ino: BigInt(syntheticFileInode(SyntheticFile.HOSTS)),
      filetype: 4,
      padding,
      nlink: 1n,
      size: BigInt(HOSTS_TEXT.length),
    })
  } finally {
    clearTimeout(deadline)
    await owner.retire()
    worker.terminate()
    channel.port2.close()
    await fixture.dispose()
  }
})
