import { TmpfsDriver } from "../vfs/index.js"
import { DiskfsDriver, FaultingMemoryDisk } from "../vfs/diskfs/index.js"
import { describeDriverConformance, RevisionModel } from "./support/driver-conformance.js"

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
