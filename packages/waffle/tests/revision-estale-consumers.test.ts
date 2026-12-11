import { expect, test } from "bun:test"
import { FilesystemError } from "../core/filesystem.js"
import { ESTALE as WASI_ESTALE } from "../core/control/errno.js"
import { createExecutableLeaseHandle, ExecutableRegistry } from "../proc/registry.js"
import { compileLeasedWasm } from "../runtime/program-definition.js"
import { exportWorkspaceArchive } from "../vfs/archive/export.js"
import { replaceWholeFileIfMatches } from "../vfs/worker/conditional-write.js"
import { VfsEngine } from "../vfs/engine.js"
import { Errno, VfsErrnoError, isVfsErrnoError } from "../vfs/errno.js"
import { TmpfsDriver } from "../vfs/tmpfs.js"
import { ROOT_CALLER, type ContentRoot } from "../vfs/types.js"
import { wasiErrnoFromError } from "../vfs/wasi/errno-map.js"
import { createEngineExecutableRegistry } from "./fixtures/vfs-executable-registry.js"
import { expectErrno } from "./support/driver-conformance.js"

// A host directory mount cannot keep a captured revision's bytes: once the file changes, a read
// through the revision fails with ESTALE. Each consumer of revisions handles that: exec and rooted
// readFile capture again once, a conditional write treats it as a mismatch, and archive export and
// a RevisionReader report it.

/** tmpfs whose next `staleReads` revision page reads fail with ESTALE. */
class StaleTmpfs extends TmpfsDriver {
  staleReads = 0
  pageReads = 0

  override async readPages(
    revision: ContentRoot,
    startPage: bigint,
    count: number,
  ): ReturnType<TmpfsDriver["readPages"]> {
    this.pageReads++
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

/** A registry that execs raw Wasm from `engine` the way the runtime does, errors included. */
function execRegistry(engine: VfsEngine) {
  const wasiError = (err: unknown) => {
    if (isVfsErrnoError(err)) return new FilesystemError(wasiErrnoFromError(err), err.message)
    return err
  }
  return new ExecutableRegistry({
    bindings: createEngineExecutableRegistry(engine).bindings,
    rawWasmAdapter: "waffle-preview1",
    rawWasmExecution: Object.freeze({
      kind: "guest",
      threads: "refuse",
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
        () => lease.release(),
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
