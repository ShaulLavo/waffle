import { describe } from "bun:test"
import { chmodSync } from "node:fs"
import { TmpfsDriver } from "../vfs/index.js"
import { DiskfsDriver, FaultingMemoryDisk } from "../vfs/diskfs/index.js"
import { HostDirectoryDriver } from "../vfs/hostfs/driver.js"
import {
  describeDriverConformance,
  RevisionModel,
  type SeedEntry,
} from "./support/driver-conformance.js"
import { makeHostScratch, seedHostTree } from "./support/host-tree.js"

/** The mode every driver under test gives its root directory. */
const ROOT_MODE = 0o755

describeDriverConformance({
  name: "tmpfs",
  capabilities: { revisions: RevisionModel.FROZEN },
  open: async (engine) => ({
    driver: new TmpfsDriver({ budget: engine.tmpfsBudget, rootMode: ROOT_MODE }),
  }),
})

describeDriverConformance({
  name: "diskfs on a memory disk",
  capabilities: { revisions: RevisionModel.FROZEN },
  open: async () => ({
    driver: await DiskfsDriver.open(new FaultingMemoryDisk(), {
      autoGc: false,
      formatIfEmpty: true,
    }),
  }),
})

/**
 * A host directory in a fresh scratch directory. A read-only mount finds its tree already on the
 * host; the suite builds a writable mount's tree through the VFS.
 */
function hostDirectory(readOnly: boolean) {
  return async (_engine: unknown, tree: readonly SeedEntry[]) => {
    const scratch = makeHostScratch()
    try {
      // `mkdtemp` makes the root 0o700; the other drivers' roots are 0o755, as the cases expect.
      chmodSync(scratch.path, ROOT_MODE)
      if (readOnly) seedHostTree(scratch.path, tree)
      return {
        driver: await HostDirectoryDriver.open(scratch.path, { readOnly }),
        dispose: async () => scratch.remove(),
      }
    } catch (error) {
      scratch.remove()
      throw error
    }
  }
}

// Host directory mounts exist only on Linux; elsewhere the mount fails ENOTSUP (hostfs tests).
describe.skipIf(process.platform !== "linux")("host directories", () => {
  describeDriverConformance({
    name: "hostfs on a host directory",
    capabilities: { revisions: RevisionModel.VALIDATED, renameExchange: false },
    open: hostDirectory(false),
  })
  describeDriverConformance({
    name: "hostfs on a read-only host directory",
    capabilities: { revisions: RevisionModel.VALIDATED, writable: false },
    open: hostDirectory(true),
  })
})
