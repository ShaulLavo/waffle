import { afterEach, expect, test } from "bun:test"
import { FilesystemError, type FileHandle } from "../core/filesystem.js"
import { NodeKinds } from "../core/node-kinds.js"
import { OpenAccess } from "../core/open-access.js"
import { Errno, VfsErrnoError } from "../vfs/errno.js"
import { VfsGuestClient } from "../vfs/transport/guest-client.js"
import { TestVfs } from "./vfs-test-fs.js"

const cleanup: (() => void)[] = []
afterEach(() => {
  for (const stop of cleanup.splice(0).reverse()) stop()
})

function testVfs(options: ConstructorParameters<typeof TestVfs>[0] = {}): TestVfs {
  const fs = new TestVfs(options)
  cleanup.push(() => fs.close())
  return fs
}

/** The node kind an open handle records (white-box: no public call reports it). */
function recordedKind(fs: TestVfs, handle: FileHandle): string | undefined {
  const handles = (fs as unknown as { handles: Map<FileHandle, { nodeKind?: string }> }).handles
  return handles.get(handle)?.nodeKind
}

const PAGE_WAIT_REFUSAL = "Atomics.wait cannot be called in this context"

/** A lane on a page's main thread: every blocking request is refused before it reaches the kernel. */
class PageThreadClient extends VfsGuestClient {
  closed = false
  override closeFdSync(): void {
    throw new TypeError(PAGE_WAIT_REFUSAL)
  }
  override invokeSync(): ReturnType<VfsGuestClient["invokeSync"]> {
    throw new TypeError(PAGE_WAIT_REFUSAL)
  }
  override close(): void {
    this.closed = true
    super.close()
  }
}

test("openAsync opens a file the caller seeks, reads and releases without blocking", async () => {
  const fs = testVfs()
  fs.writeFile("/greeting", new TextEncoder().encode("hello world"))
  const handle = await fs.openAsync("/greeting", { access: OpenAccess.READ })
  const fd = fs.kernelFd(handle)
  expect(fs.client.readSlot(fd)).toBeDefined()
  expect(await fs.seekAsync(handle, 6n, "set")).toBe(6n)
  expect(new TextDecoder().decode(await fs.readAsync(handle, 16))).toBe("world")
  await fs.releaseAsync(handle)
  expect(fs.client.readSlot(fd)).toBeUndefined()
  // A released handle names nothing: a second release is a no-op, as `release`'s is.
  await fs.releaseAsync(handle)
})

test("releaseAsync closes the slot only when its last reference goes", async () => {
  const fs = testVfs()
  const handle = await fs.openAsync("/", { access: OpenAccess.READ, directory: true })
  expect((await fs.statAsync(handle)).kind).toBe(NodeKinds.DIRECTORY)
  const fd = fs.kernelFd(handle)
  fs.retain(handle)
  await fs.releaseAsync(handle)
  expect(fs.client.readSlot(fd)).toBeDefined()
  await fs.releaseAsync(handle)
  expect(fs.client.readSlot(fd)).toBeUndefined()
})

test("openAsync reports a missing path as a filesystem error", async () => {
  const fs = testVfs()
  const missing = await fs.openAsync("/missing", { access: OpenAccess.READ }).catch((e) => e)
  expect(missing).toBeInstanceOf(FilesystemError)
  expect((missing as FilesystemError).errno).toBe(44)
})

test("a blocking release the thread refuses fails loudly instead of leaking the slot", async () => {
  const fs = testVfs({ guestClient: PageThreadClient })
  const handle = await fs.openAsync("/", { access: OpenAccess.READ, directory: true })
  const fd = fs.kernelFd(handle)
  expect(() => fs.release(handle)).toThrow(PAGE_WAIT_REFUSAL)
  // The refused close left the slot open: close it the way the page can.
  expect(fs.client.readSlot(fd)).toBeDefined()
  await fs.client.closeFd(fd)
  expect(fs.client.readSlot(fd)).toBeUndefined()
  // The async release never blocks, so the same lane closes what it opens.
  const again = await fs.openAsync("/", { access: OpenAccess.READ, directory: true })
  const againFd = fs.kernelFd(again)
  await fs.releaseAsync(again)
  expect(fs.client.readSlot(againFd)).toBeUndefined()
})

test("openAsync records the kind of node it opened", async () => {
  const fs = testVfs()
  fs.writeFile("/plain", new TextEncoder().encode("x"))
  const file = await fs.openAsync("/plain", { access: OpenAccess.READ })
  // Opened without `directory`, the root is still recorded as a directory.
  const root = await fs.openAsync("/", { access: OpenAccess.READ })
  expect(recordedKind(fs, file)).toBe(NodeKinds.FILE)
  expect(recordedKind(fs, root)).toBe(NodeKinds.DIRECTORY)
  await fs.releaseAsync(file)
  await fs.releaseAsync(root)
})

test("a blocking release while the lane is busy throws EBUSY and keeps the slot open", async () => {
  const fs = testVfs()
  const handle = await fs.openAsync("/", { access: OpenAccess.READ, directory: true })
  const fd = fs.kernelFd(handle)
  const busy = fs.statAsync(handle)
  let refused: unknown
  try {
    fs.release(handle)
  } catch (error) {
    refused = error
  }
  expect(refused).toBeInstanceOf(VfsErrnoError)
  expect((refused as VfsErrnoError).errno).toBe(Errno.EBUSY)
  expect((await busy).kind).toBe(NodeKinds.DIRECTORY)
  // The close never ran: the slot is still open until the lane closes it.
  expect(fs.client.readSlot(fd)).toBeDefined()
  await fs.client.closeFd(fd)
  expect(fs.client.readSlot(fd)).toBeUndefined()
})

test("close closes the client even when its cached directories cannot be released", () => {
  const fs = testVfs({ guestClient: PageThreadClient })
  fs.preopen("/", 10)
  expect(() => fs.close()).toThrow(PAGE_WAIT_REFUSAL)
  expect((fs.client as PageThreadClient).closed).toBe(true)
})
