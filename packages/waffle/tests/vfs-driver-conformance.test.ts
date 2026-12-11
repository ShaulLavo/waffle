import { describe } from "bun:test"
import { TmpfsDriver } from "../vfs/index.js"
import { DiskfsDriver, FaultingMemoryDisk } from "../vfs/diskfs/index.js"
import { HostDirectoryDriver } from "../vfs/hostfs/driver.js"
import { describeDriverConformance, RevisionModel } from "./support/driver-conformance.js"
import { makeHostScratch, seedHostTree } from "./support/host-tree.js"

describeDriverConformance({
  name: "tmpfs",
  capabilities: { revisions: RevisionModel.FROZEN },
  open: async (engine) => ({
    driver: new TmpfsDriver({ budget: engine.tmpfsBudget, rootMode: 0o755 }),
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

// Host directory mounts exist only on Linux; elsewhere the mount fails ENOTSUP (hostfs tests).
describe.skipIf(process.platform !== "linux")("host directories", () => {
  describeDriverConformance({
    name: "hostfs on a host directory",
    capabilities: { revisions: RevisionModel.VALIDATED, writable: false },
    open: async (_engine, tree) => {
      const scratch = makeHostScratch()
      try {
        seedHostTree(scratch.path, tree)
        return {
          driver: await HostDirectoryDriver.open(scratch.path),
          dispose: async () => scratch.remove(),
        }
      } catch (error) {
        scratch.remove()
        throw error
      }
    },
  })
})
