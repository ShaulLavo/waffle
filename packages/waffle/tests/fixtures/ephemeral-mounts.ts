import { workerClock } from "../../vfs/kernel/kernel-clock.js"
import { kernelProcfsSystem } from "../../vfs/worker/kernel-procfs-system.js"
import type { DevfsDriver } from "../../vfs/devfs.js"
import type { VfsEngine } from "../../vfs/engine.js"
import type { ProcfsDriver } from "../../vfs/procfs.js"
import { TmpfsDriver } from "../../vfs/tmpfs.js"

/** Machine-wide files for tests that mount procfs without a process table. */
export const PROCFS_OPTIONS = {
  system: kernelProcfsSystem(workerClock, { cpus: 2, release: "6.12.0" }),
}

/** Mount tmpfs `/`, `/tmp` and `/run`, then `/proc` and `/dev` when given. */
export async function mountDefaultEphemeral(
  engine: VfsEngine,
  options: { readonly procfs?: ProcfsDriver; readonly devfs?: DevfsDriver } = {},
): Promise<void> {
  const budget = engine.tmpfsBudget
  await engine.mount({ at: "/", driver: new TmpfsDriver({ budget, rootMode: 0o755 }) })
  for (const [at, rootMode] of [
    ["/tmp", 0o1777],
    ["/run", 0o755],
  ] as const) {
    const driver = new TmpfsDriver({ budget, rootMode })
    await engine.mount({ at, driver, createMountPoint: true })
  }
  if (options.procfs)
    await engine.mount({ at: "/proc", driver: options.procfs, createMountPoint: true })
  if (options.devfs)
    await engine.mount({ at: "/dev", driver: options.devfs, createMountPoint: true })
}
