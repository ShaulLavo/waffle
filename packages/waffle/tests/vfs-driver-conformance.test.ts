import { TmpfsDriver } from "../vfs/index.js"
import { DiskfsDriver, FaultingMemoryDisk } from "../vfs/diskfs/index.js"
import { describeDriverConformance } from "./support/driver-conformance.js"

describeDriverConformance({
  name: "tmpfs",
  open: async (engine) => new TmpfsDriver({ budget: engine.tmpfsBudget, rootMode: 0o755 }),
})

describeDriverConformance({
  name: "diskfs on a memory disk",
  open: () => DiskfsDriver.open(new FaultingMemoryDisk(), { autoGc: false, formatIfEmpty: true }),
})
