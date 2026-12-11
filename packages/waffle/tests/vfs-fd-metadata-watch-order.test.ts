import { expect, test } from "bun:test"
import { DiskfsDriver, FaultingMemoryDisk } from "../vfs/diskfs/index.js"
import { VfsEngine } from "../vfs/engine.js"
import { fchmodOpenFile, openAtDir } from "../vfs/engine-wasi-ops.js"

const enc = new TextEncoder()
const dec = new TextDecoder()

test("fchmod publishes its watch change before the next mutation's", async () => {
  const driver = await DiskfsDriver.open(new FaultingMemoryDisk(), { formatIfEmpty: true })
  const engine = new VfsEngine()
  await engine.mount({ at: "/", driver })
  const root = await engine.openRoot("/")
  for (const name of ["a.txt", "b.txt"]) {
    const fd = await root.open(name, { access: "write", create: true })
    await fd.close()
  }
  const a = await openAtDir(engine, enc.encode("/a.txt"), { access: "read" })
  const b = await openAtDir(engine, enc.encode("/b.txt"), { access: "read" })
  const watcher = root.watch({ recursive: true })[Symbol.asyncIterator]()

  // Hold the first watch lookup: the one projecting a.txt's change into a path.
  const getParentLinks = driver.getParentLinks.bind(driver)
  const { promise: held, resolve: holding } = Promise.withResolvers<void>()
  const { promise: released, resolve: release } = Promise.withResolvers<void>()
  let lookups = 0
  driver.getParentLinks = async (inode, limit) => {
    if (++lookups === 1) {
      holding()
      await released
    }
    return getParentLinks(inode, limit)
  }

  try {
    let firstSettled = false
    const first = fchmodOpenFile(engine, a, 0o600).finally(() => {
      firstSettled = true
    })
    await held
    // Every microtask turn runs before a timer: an fchmod that does not wait for its watch change
    // has settled by now.
    await Bun.sleep(0)
    expect(firstSettled).toBe(false)
    const second = fchmodOpenFile(engine, b, 0o600)
    await Bun.sleep(0)
    release()
    await Promise.all([first, second])
    const paths: string[] = []
    while (paths.length < 2) {
      const batch = await watcher.next()
      if (batch.done) throw new Error("Watch ended early")
      if (batch.value.kind !== "changes") continue
      for (const change of batch.value.changes) paths.push(dec.decode(change.path))
    }
    expect(paths).toEqual(["a.txt", "b.txt"])
  } finally {
    release()
    await watcher.return?.()
    await a.close()
    await b.close()
    await driver.release()
  }
})
