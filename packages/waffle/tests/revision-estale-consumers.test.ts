import { afterEach, expect, test } from "bun:test"
import { FilesystemError } from "../core/filesystem.js"
import { ESTALE as WASI_ESTALE } from "../core/control/errno.js"
import {
  type AdapterExecution,
  createExecutableLeaseHandle,
  ExecutableRegistry,
  ExecutionKind,
} from "../proc/registry.js"
import { compileLeasedWasm } from "../runtime/program-definition.js"
import { exportWorkspaceArchive } from "../vfs/archive/export.js"
import { replaceWholeFileIfMatches } from "../vfs/worker/conditional-write.js"
import { VfsEngine } from "../vfs/engine.js"
import { Errno, VfsErrnoError, isVfsErrnoError } from "../vfs/errno.js"
import { TmpfsDriver } from "../vfs/tmpfs.js"
import { FsContextTable } from "../vfs/kernel/process-table.js"
import { VfsGuestClient } from "../vfs/transport/guest-client.js"
import { VfsKernelDispatcher } from "../vfs/transport/kernel-dispatcher.js"
import {
  LANE_PAYLOAD_BYTES,
  LANE_TOTAL_BYTES,
  WORD_OWNER_EPOCH,
} from "../vfs/transport/lane-layout.js"
import { LaneSupervisor } from "../vfs/transport/supervisor.js"
import { ROOT_CALLER, type CallerContext, type ContentRoot, type InodeId } from "../vfs/types.js"
import { wasiErrnoFromError } from "../vfs/wasi/errno-map.js"
import { WALK_ATTEMPTS } from "../vfs/walk-retry.js"
import { createEngineExecutableRegistry } from "./fixtures/vfs-executable-registry.js"
import { expectErrno } from "./support/driver-conformance.js"

// A host directory mount cannot keep a captured revision's bytes: once the file changes, a read
// through the revision fails with ESTALE. Each consumer of revisions handles that: exec and rooted
// readFile capture again once, a conditional write and a content match treat it as a mismatch,
// archive export and a RevisionReader report it, and a guest read captures again before it has
// delivered a byte and ends short after, since a local read never fails ESTALE.

/**
 * tmpfs whose revision page reads fail with ESTALE: the next `staleReads` of them, once
 * `freshReads` more have succeeded. `vanishing` makes every capture fail ENOENT, as for an
 * inode freed after its lookup.
 */
class StaleTmpfs extends TmpfsDriver {
  staleReads = 0
  freshReads = 0
  pageReads = 0
  captures = 0
  releases = 0
  vanishing = false

  override async captureRevision(context: CallerContext, inode: InodeId): Promise<ContentRoot> {
    this.captures++
    if (this.vanishing) throw new VfsErrnoError(Errno.ENOENT, "The inode was freed")
    return super.captureRevision(context, inode)
  }

  override releaseRevision(revision: ContentRoot): void {
    this.releases++
    super.releaseRevision(revision)
  }

  override async readPages(
    revision: ContentRoot,
    startPage: bigint,
    count: number,
  ): ReturnType<TmpfsDriver["readPages"]> {
    this.pageReads++
    if (this.freshReads > 0) {
      this.freshReads--
      return super.readPages(revision, startPage, count)
    }
    if (this.staleReads > 0) {
      this.staleReads--
      throw new VfsErrnoError(Errno.ESTALE, "The file changed since its revision was captured")
    }
    return super.readPages(revision, startPage, count)
  }
}

const enc = new TextEncoder()
const dec = new TextDecoder()

async function mountStale() {
  const driver = new StaleTmpfs({ rootMode: 0o755 })
  const engine = new VfsEngine()
  await engine.mount({ at: "/", driver, type: "tmpfs" })
  const root = await engine.openRoot("/", {}, ROOT_CALLER)
  return { driver, engine, root }
}

async function writeFile(
  root: Awaited<ReturnType<typeof mountStale>>["root"],
  path: string,
  text: string,
) {
  const file = await root.open(path, { access: "write", create: true, truncate: true, mode: 0o755 })
  await file.write(enc.encode(text))
  await file.close()
}

test("rooted readFile captures again once after a stale read, then reports ESTALE", async () => {
  const { driver, root } = await mountStale()
  await writeFile(root, "f", "contents")
  driver.staleReads = 1
  expect(dec.decode((await root.readFile("f")).bytes)).toBe("contents")
  driver.staleReads = 2
  await expectErrno(root.readFile("f"), Errno.ESTALE)
  await root.close()
})

test("a RevisionReader reports ESTALE from a read", async () => {
  const { driver, root } = await mountStale()
  await writeFile(root, "f", "contents")
  const reader = await root.openRevision("f")
  driver.staleReads = 1
  await expectErrno(reader.read(new Uint8Array(8), 0n), Errno.ESTALE)
  // The reader stays usable; a later read that is not stale succeeds.
  const buf = new Uint8Array(8)
  expect(dec.decode(buf.subarray(0, await reader.read(buf, 0n)))).toBe("contents")
  await reader.close()
  await root.close()
})

test("a conditional write whose expected content reads stale is a mismatch (EAGAIN)", async () => {
  const { driver, engine, root } = await mountStale()
  await writeFile(root, "f", "old")
  driver.staleReads = 1
  const replace = () =>
    replaceWholeFileIfMatches(
      engine,
      "/f",
      enc.encode("new"),
      false,
      enc.encode("old"),
      undefined,
      undefined,
    )
  await expectErrno(replace(), Errno.EAGAIN)
  expect(dec.decode((await root.readFile("f")).bytes)).toBe("old")
  await replace()
  expect(dec.decode((await root.readFile("f")).bytes)).toBe("new")
  await root.close()
})

test("an archive export fails with ESTALE when a file's revision reads stale", async () => {
  const { driver, root } = await mountStale()
  await writeFile(root, "f", "contents")
  await root.close()
  driver.staleReads = 1
  const stream = exportWorkspaceArchive({ driver, sourceUuid: "stale-source", commit: 1n })
  const reader = stream.getReader()
  const drain = async () => {
    while (!(await reader.read()).done) {
      // Each frame is discarded; only the stream's outcome matters.
    }
  }
  await expectErrno(drain(), Errno.ESTALE)
})

/** An empty Preview 1 module that imports nothing: enough to compile and admit. */
const PROGRAM = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0])

/**
 * A registry that execs raw Wasm from `engine` the way the runtime does, errors included.
 * `onLeaseRelease` runs as each lease is released, after its attempt has settled.
 */
function execRegistry(engine: VfsEngine, onLeaseRelease: () => void = () => undefined) {
  const wasiError = (err: unknown) => {
    if (isVfsErrnoError(err)) return new FilesystemError(wasiErrnoFromError(err), err.message)
    return err
  }
  return new ExecutableRegistry({
    bindings: createEngineExecutableRegistry(engine).bindings,
    rawWasmAdapter: "waffle-preview1",
    rawWasmExecution: Object.freeze<AdapterExecution>({
      kind: ExecutionKind.GUEST,
      launch: () => {
        throw new Error("not launched by this test")
      },
    }),
    acquireLease: async (path) => {
      const lease = await engine.acquireExecutableLease(path).catch((err) => {
        throw wasiError(err)
      })
      if (!lease) return undefined
      return createExecutableLeaseHandle(
        { ...lease, leaseId: 1, size: Number(lease.size) },
        (_id, maxBytes) =>
          lease.readAll(maxBytes).catch((err) => {
            throw wasiError(err)
          }),
        async () => {
          onLeaseRelease()
          await lease.release()
        },
      )
    },
    probe: async () => undefined,
    compileRawWasm: (lease) => compileLeasedWasm(lease, () => {}),
  })
}

test("exec looks up and captures once more after a stale read, then fails with ESTALE", async () => {
  const { driver, engine, root } = await mountStale()
  const file = await root.open("prog.wasm", { access: "write", create: true, mode: 0o755 })
  await file.write(PROGRAM)
  await file.close()
  const registry = execRegistry(engine)
  driver.staleReads = 1
  const prepared = await registry.prepare("/prog.wasm")
  expect(prepared.kind).toBe("module")
  driver.staleReads = 2
  const failure = await registry.prepare("/prog.wasm").catch((err: unknown) => err)
  expect(failure).toMatchObject({ errno: WASI_ESTALE })
  await root.close()
})

test("an exec aborted during a stale first attempt fails without a second capture", async () => {
  const { driver, engine, root } = await mountStale()
  const file = await root.open("prog.wasm", { access: "write", create: true, mode: 0o755 })
  await file.write(PROGRAM)
  await file.close()
  // The prefix read at lookup succeeds and the module read goes stale. The spawn is aborted as
  // the failed attempt releases its lease, after every abortable wait has passed the stale error
  // on, so only the registry's own check can stop the retry.
  const abort = new AbortController()
  const registry = execRegistry(engine, () => abort.abort())
  driver.freshReads = 1
  driver.staleReads = 1
  const before = driver.captures
  const failure = await registry
    .prepare("/prog.wasm", "/", undefined, undefined, undefined, undefined, undefined, {
      signal: abort.signal,
    })
    .catch((err: unknown) => err)
  expect(failure).toMatchObject({ errno: WASI_ESTALE })
  expect(driver.captures - before).toBe(1)
  await root.close()
})

test("a readFile whose inode keeps vanishing walks WALK_ATTEMPTS times, not once more each", async () => {
  const { driver, root } = await mountStale()
  await writeFile(root, "f", "contents")
  driver.vanishing = true
  const before = driver.captures
  await expectErrno(root.readFile("f"), Errno.ESTALE)
  expect(driver.captures - before).toBe(WALK_ATTEMPTS)
  await root.close()
})

test("a content match whose expected bytes read stale does not match", async () => {
  const { driver, engine, root } = await mountStale()
  await writeFile(root, "f", "contents")
  driver.staleReads = 1
  expect(await engine.matchFileContent("/f", enc.encode("contents"))).toEqual({ matched: false })
  expect((await engine.matchFileContent("/f", enc.encode("contents"))).matched).toBe(true)
  await root.close()
})

const cleanups: (() => void | Promise<void>)[] = []
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!()
})

/** A guest attached to `engine` through a kernel dispatcher, as a process's lane is. */
function attachGuest(engine: VfsEngine): VfsGuestClient {
  const supervisor = new LaneSupervisor()
  const dispatcher = new VfsKernelDispatcher(engine, supervisor, {
    processTable: new FsContextTable(engine),
  })
  cleanups.push(() => dispatcher.close())
  const sab = new SharedArrayBuffer(LANE_TOTAL_BYTES)
  Atomics.store(new Int32Array(sab), WORD_OWNER_EPOCH, 1)
  const channel = new MessageChannel()
  const admitted = supervisor.registerExternalLane(1, sab)
  dispatcher.attachLane(admitted.view, channel.port1, { caller: ROOT_CALLER })
  const client = new VfsGuestClient({
    laneId: 1,
    sab,
    doorbellPort: channel.port2,
    ownerEpoch: 1,
    caller: ROOT_CALLER,
  })
  cleanups.push(() => client.close())
  return client
}

/** Two lane frames of file bytes, so a read spans a frame boundary. */
const TWO_FRAMES = 2 * LANE_PAYLOAD_BYTES

function pattern(length: number): Uint8Array<ArrayBuffer> {
  return Uint8Array.from({ length }, (_, index) => index % 251)
}

test("a guest read captures again when the host appends before it delivered a byte", async () => {
  const { driver, engine, root } = await mountStale()
  await writeFile(root, "log", "one\n")
  const guest = attachGuest(engine)
  const fd = await guest.open("/log", { access: "read" })
  const buf = new Uint8Array(64)
  driver.staleReads = 1
  expect(dec.decode(buf.subarray(0, await guest.read(fd, buf)))).toBe("one\n")
  // `tail -f`: the host appends, and the next read sees the new line.
  const appender = await root.open("log", { access: "write", append: true })
  await appender.write(enc.encode("two\n"))
  await appender.close()
  driver.staleReads = 1
  expect(dec.decode(buf.subarray(0, await guest.read(fd, buf)))).toBe("two\n")
  // Two changes in a row are a read error, never ESTALE.
  driver.staleReads = 2
  await expectErrno(guest.read(fd, buf, 0n), Errno.EIO)
  await guest.closeFd(fd)
  await root.close()
})

test("a guest read that has delivered bytes ends short when the file changes", async () => {
  const { driver, engine, root } = await mountStale()
  const bytes = pattern(TWO_FRAMES)
  const file = await root.open("big", { access: "write", create: true, mode: 0o644 })
  await file.write(bytes)
  await file.close()
  const guest = attachGuest(engine)
  const fd = await guest.open("/big", { access: "read" })
  const buf = new Uint8Array(TWO_FRAMES)
  driver.freshReads = 1
  driver.staleReads = 1
  const first = await guest.read(fd, buf)
  expect(first).toBe(LANE_PAYLOAD_BYTES)
  expect(buf.subarray(0, first)).toEqual(bytes.subarray(0, first))
  // The cursor moved by what was delivered; the next read returns the rest.
  const rest = await guest.read(fd, buf)
  expect(first + rest).toBe(TWO_FRAMES)
  expect(buf.subarray(0, rest)).toEqual(bytes.subarray(first))
  await guest.closeFd(fd)
  await root.close()
})

/** Event-loop turns to wait for a reply's stream to be closed after the guest has the reply. */
const CLOSE_TURNS = 100

/** Wait until every revision `driver` captured is released, or `CLOSE_TURNS` turns pass. */
async function untilBalanced(driver: StaleTmpfs): Promise<void> {
  for (let turn = 0; turn < CLOSE_TURNS && driver.captures !== driver.releases; turn++) {
    await new Promise((resolve) => setImmediate(resolve))
  }
}

test("a guest readFile captures again before its first frame and fails EIO after", async () => {
  const { driver, engine, root } = await mountStale()
  await writeFile(root, "f", "contents")
  const guest = attachGuest(engine)
  driver.staleReads = 1
  expect(dec.decode((await guest.readFile("/f")).bytes)).toBe("contents")
  // The stale first attempt's stream was closed before the retry: every capture is released.
  await untilBalanced(driver)
  expect(driver.releases).toBe(driver.captures)
  driver.staleReads = 2
  await expectErrno(guest.readFile("/f"), Errno.EIO)
  await untilBalanced(driver)
  expect(driver.releases).toBe(driver.captures)

  // A change after the first frame went out fails the whole read, never a prefix of it.
  const bytes = pattern(TWO_FRAMES)
  const big = await root.open("big", { access: "write", create: true, mode: 0o644 })
  await big.write(bytes)
  await big.close()
  driver.freshReads = 1
  driver.staleReads = 1
  await expectErrno(guest.readFile("/big"), Errno.EIO)
  await untilBalanced(driver)
  expect(driver.releases).toBe(driver.captures)
  // The next read sees the file whole.
  expect((await guest.readFile("/big")).bytes).toEqual(bytes)
  await root.close()
})
