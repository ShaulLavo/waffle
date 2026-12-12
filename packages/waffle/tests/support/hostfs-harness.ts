import assert from "node:assert/strict"
import { TmpfsDriver, VfsEngine, VfsErrnoError, type ErrnoCode } from "../../vfs/index.js"
import { HostDirectoryDriver, type HostDirectoryOptions } from "../../vfs/hostfs/driver.js"
import type { MountId } from "../../vfs/types.js"
import { nodeHostCalls, type HostCalls, type HostHandle } from "../../vfs/hostfs/host-calls.js"

const dec = new TextDecoder()
const READ_CHUNK = 4096

/** Where the harness mounts the host directory in the guest namespace. */
export const HOST_MOUNT = "/mnt/host"

export interface HostCallTools {
  /** The production calls, with the name every handle was opened by recorded. */
  readonly base: HostCalls
  /**
   * The name a handle was opened by, or reopened through a handle opened by; none for the mount
   * root.
   */
  nameOf(handle: HostHandle): string | undefined
}

/** Production host calls with `change` applied, for injecting host behaviour. */
export function hostCallsWith(change: (tools: HostCallTools) => Partial<HostCalls>): HostCalls {
  const names = new WeakMap<HostHandle, string>()
  const base: HostCalls = {
    ...nodeHostCalls,
    openPath: async (dir, name) => {
      const handle = await nodeHostCalls.openPath(dir, name)
      names.set(handle, dec.decode(name))
      return handle
    },
    reopenData: async (through, mode) => {
      const handle = await nodeHostCalls.reopenData(through, mode)
      const name = names.get(through)
      if (name !== undefined) names.set(handle, name)
      return handle
    },
  }
  return { ...base, ...change({ base, nameOf: (handle) => names.get(handle) }) }
}

/**
 * Overrides that report `ino` for every handle opened by, and every entry named, one of `names`.
 * ext4 hands a freed inode number to the next file; this makes that happen on any filesystem.
 */
export function reportingInode(
  { base, nameOf }: HostCallTools,
  names: ReadonlySet<string>,
  ino: bigint,
): Partial<HostCalls> {
  return {
    fstat: async (handle) => {
      const stat = await base.fstat(handle)
      return names.has(nameOf(handle) ?? "") ? { ...stat, ino } : stat
    },
    lstat: async (dir, name) => {
      const stat = await base.lstat(dir, name)
      return names.has(dec.decode(name)) ? { ...stat, ino } : stat
    },
  }
}

export interface MountedHost {
  readonly engine: VfsEngine
  readonly driver: HostDirectoryDriver
  /** The host mount's id in `engine`. */
  readonly mountId: MountId
  close(): Promise<void>
}

/** A guest namespace on tmpfs with the host directory `path` mounted at `HOST_MOUNT`. */
export async function mountHost(
  path: string,
  options: HostDirectoryOptions = {},
): Promise<MountedHost> {
  const engine = new VfsEngine()
  await engine.mount({
    at: "/",
    driver: new TmpfsDriver({ budget: engine.tmpfsBudget, rootMode: 0o755 }),
  })
  const driver = await HostDirectoryDriver.open(path, options)
  const mounted = await engine.mount({ at: HOST_MOUNT, driver, createMountPoint: true })
  return {
    engine,
    driver,
    mountId: mounted.id,
    close: async () => {
      await engine.unmount(mounted.id, { detach: true }).catch(() => undefined)
      await driver.release()
    },
  }
}

/** Await `promise` and check it fails with `errno`. */
export async function rejectsWith(promise: Promise<unknown>, errno: ErrnoCode): Promise<void> {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof VfsErrnoError, `expected a VfsErrnoError, got ${String(error)}`)
    assert.equal(error.errno, errno, error.message)
    return true
  })
}

/** The guest path of `relative` below the host mount. */
export function inHost(relative: string): string {
  return `${HOST_MOUNT}/${relative}`
}

/** Read a whole file by guest path, following symlinks across mounts as a guest open does. */
export async function guestRead(engine: VfsEngine, path: string): Promise<string> {
  const file = await engine.openPath(path, { access: "read" })
  try {
    const chunks: Uint8Array[] = []
    for (;;) {
      const chunk = new Uint8Array(READ_CHUNK)
      const count = await file.read(chunk)
      if (count === 0) break
      chunks.push(chunk.subarray(0, count))
    }
    return chunks.map((chunk) => dec.decode(chunk, { stream: true })).join("") + dec.decode()
  } finally {
    await file.close()
  }
}

type Rooted = Awaited<ReturnType<VfsEngine["openRoot"]>>

/** The sorted names in `dir`'s root directory. */
export async function namesIn(dir: Rooted): Promise<string[]> {
  const out: string[] = []
  for await (const page of dir.readdir(".")) {
    for (const entry of page) out.push(dec.decode(entry.name))
  }
  out.sort()
  return out
}

/** The sorted names in a directory, by guest path. */
export async function guestList(engine: VfsEngine, path: string): Promise<string[]> {
  const dir = await engine.openRoot(path)
  try {
    return await namesIn(dir)
  } finally {
    await dir.close()
  }
}
