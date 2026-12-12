import { expect, test } from "bun:test"
import { InterruptModuleCache } from "../interrupt/loader-internal.js"
import { createExecutableLeaseHandle, type ExecutableLeaseHandle } from "../proc/registry.js"
import { compileLeasedWasm } from "../runtime/program-definition.js"
import { VfsEngine } from "../vfs/engine.js"
import { TmpfsDriver } from "../vfs/tmpfs.js"
import { ROOT_CALLER, type CallerContext, type ContentRoot, type InodeId } from "../vfs/types.js"
import { ExecutableLeaseTable } from "../vfs/worker/executable-leases.js"
import type { HostAcquiredExecutableLease } from "../vfs/worker/protocol.js"

// A driver marks a revision `reusable: false` when its identity and version do not prove its
// bytes. Such a revision travels from the driver to the process registry's lease handle, and exec
// reads it on every compile instead of reusing the module compiled for an earlier capture.

/** An empty module with a one-byte custom section, so each `id` hashes differently. */
const programBytes = (id: number) => new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 0, 3, 1, 120, id])
const EXEC_MODE = 0o755

class RacyTmpfs extends TmpfsDriver {
  override async captureRevision(context: CallerContext, inode: InodeId): Promise<ContentRoot> {
    return { ...(await super.captureRevision(context, inode)), reusable: false }
  }
}

/** Acquire `/prog` on `driver` through the kernel worker's lease table, as exec does. */
async function acquireThroughWorker(driver: TmpfsDriver): Promise<ExecutableLeaseHandle> {
  const engine = new VfsEngine()
  await engine.mount({ at: "/", driver, type: "tmpfs" })
  const root = await engine.openRoot("/", {}, ROOT_CALLER)
  const file = await root.open("prog", { access: "write", create: true, mode: EXEC_MODE })
  await file.write(programBytes(1))
  await file.close()
  await root.close()
  const table = new ExecutableLeaseTable(engine, (_cwd, fn) => fn(undefined), ROOT_CALLER)
  const { response } = await table.acquire(1, "/prog")
  if (!response.ok) throw new Error("the lease table refused /prog")
  const acquired = response.result as HostAcquiredExecutableLease
  await table.release(acquired.leaseId)
  return createExecutableLeaseHandle(
    acquired,
    async () => programBytes(1),
    async () => {},
  )
}

test("a driver's non-reusable revision reaches the exec lease handle", async () => {
  // Absent means reusable, as on `ContentRoot`.
  expect((await acquireThroughWorker(new TmpfsDriver({ rootMode: EXEC_MODE }))).reusable).toBe(
    undefined,
  )
  expect((await acquireThroughWorker(new RacyTmpfs({ rootMode: EXEC_MODE }))).reusable).toBe(false)
})

/** A lease on fixed bytes that counts its reads. */
function countingLease(id: number, reusable: boolean): ExecutableLeaseHandle & { reads: number } {
  const lease = {
    path: `/reusable-${reusable}-${id}`,
    fileIdentity: `reusable-test:${reusable}:${id}`,
    contentVersion: "1",
    size: programBytes(id).byteLength,
    reusable,
    prefix: programBytes(id),
    reads: 0,
    retain() {},
    release() {},
    async readAll() {
      lease.reads++
      return programBytes(id)
    },
  }
  return lease
}

test("exec reads a non-reusable revision on every compile and reuses a reusable one", async () => {
  const assertLive = () => {}
  const racy = countingLease(2, false)
  const first = await compileLeasedWasm(racy, assertLive)
  expect(await compileLeasedWasm(racy, assertLive)).toBe(first)
  expect(racy.reads).toBe(2)

  const proven = countingLease(3, true)
  await compileLeasedWasm(proven, assertLive)
  await compileLeasedWasm(proven, assertLive)
  expect(proven.reads).toBe(1)
})

test("a non-reusable revision bypasses the revision index but not the content-hash cache", async () => {
  const cache = new InterruptModuleCache(2, null)
  let reads = 0
  const read = (id: number) => async () => {
    reads++
    return programBytes(id)
  }
  const size = programBytes(0).byteLength
  const racy = { reusable: false }
  const first = await cache.compileRevision("racy:1", size, read(4), () => "ordinary", racy)
  expect(await cache.compileRevision("racy:1", size, read(4), () => "ordinary", racy)).toBe(first)
  // The key is never reused for other bytes: changed bytes under it get their own module.
  const changed = await cache.compileRevision("racy:1", size, read(5), () => "ordinary", racy)
  expect(changed).not.toBe(first)
  expect(reads).toBe(3)
  expect(cache.revisionIndexSize).toBe(0)
})

/** Concurrent execs of one non-reusable capture. */
const CONCURRENT_EXECS = 4

test("concurrent compiles of a non-reusable revision share one read and one load reservation", async () => {
  // One active load at a time: a second reservation would be refused as over budget.
  const cache = new InterruptModuleCache(2, null, { maxActiveEntries: 1 })
  let reads = 0
  const read = async () => {
    reads++
    return programBytes(6)
  }
  const size = programBytes(6).byteLength
  const loads = Array.from({ length: CONCURRENT_EXECS }, () =>
    cache.compileRevision("racy:2", size, read, () => "ordinary", { reusable: false }),
  )
  const modules = await Promise.all(loads)
  expect(new Set(modules).size).toBe(1)
  expect(reads).toBe(1)
  expect(cache.revisionIndexSize).toBe(0)
})

test("a non-reusable capture is never served from a key a reusable compile indexed", async () => {
  const cache = new InterruptModuleCache(2, null)
  const size = programBytes(0).byteLength
  const indexed = await cache.compileRevision(
    "key:1",
    size,
    async () => programBytes(7),
    () => {
      return "ordinary"
    },
  )
  expect(cache.revisionIndexSize).toBe(1)
  let reads = 0
  const changed = async () => {
    reads++
    return programBytes(8)
  }
  const racy = { reusable: false }
  const fresh = await cache.compileRevision("key:1", size, changed, () => "ordinary", racy)
  expect(reads).toBe(1)
  expect(fresh).not.toBe(indexed)
})
