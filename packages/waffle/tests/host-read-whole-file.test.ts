import { expect, test } from "bun:test"
import { encodeBytePath } from "../vfs/bytes.js"
import { DevfsDriver } from "../vfs/devfs.js"
import { VfsEngine } from "../vfs/engine.js"
import { Errno } from "../vfs/errno.js"
import { TmpfsBudget, TmpfsDriver } from "../vfs/tmpfs.js"
import { ROOT_CALLER, type CallerContext, type InodeId } from "../vfs/types.js"
import { readWholeFile } from "../vfs/worker/host-file-io.js"

// The page's whole-file read takes a generated file's render by reading to end of file, as Linux
// readers of `/proc` do, because such a file may report size 0. Every other file, devices
// included, is read up to the size it reports.

/** More than twice the reader's first 4 KiB buffer, so it grows twice. */
const RENDER = new Uint8Array(10_000).map((_, index) => index % 251)

/** A tmpfs whose files read as one fixed render, and report the size tmpfs stores: 0. */
class RenderingTmpfs extends TmpfsDriver {
  async renderFile(_context: CallerContext, _inode: InodeId): Promise<Uint8Array> {
    return RENDER
  }
}

async function engineWithMounts() {
  const budget = new TmpfsBudget(1 << 20)
  const engine = new VfsEngine({ tmpfsBudget: budget })
  await engine.mount({
    at: "/",
    type: "tmpfs",
    driver: new TmpfsDriver({ budget, rootMode: 0o777 }),
  })
  await engine.mount({
    at: "/gen",
    type: "tmpfs",
    driver: new RenderingTmpfs({ budget, rootMode: 0o777 }),
    createMountPoint: true,
  })
  await engine.mount({
    at: "/dev",
    type: "devfs",
    driver: new DevfsDriver(),
    createMountPoint: true,
  })
  const created = await engine.openPath(
    encodeBytePath("/gen/report"),
    { access: "readwrite", create: true, mode: 0o644 },
    ROOT_CALLER,
  )
  await created.close()
  return engine
}

test("a generated file's render past the first buffer reads whole, up to the limit", async () => {
  const engine = await engineWithMounts()
  expect(await readWholeFile(engine, "/gen/report")).toEqual(RENDER)
  expect(await readWholeFile(engine, "/gen/report", RENDER.byteLength)).toEqual(RENDER)
  await expect(readWholeFile(engine, "/gen/report", RENDER.byteLength - 1)).rejects.toMatchObject({
    errno: Errno.ERANGE,
  })
})

test("a device reads up to its reported size of 0, so the page's read returns nothing", async () => {
  const engine = await engineWithMounts()
  for (const path of ["/dev/zero", "/dev/urandom"])
    expect((await readWholeFile(engine, path)).byteLength).toBe(0)
})
