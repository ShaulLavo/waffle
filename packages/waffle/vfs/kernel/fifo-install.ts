import type { VfsOpenFile } from "../ofd.js"
import type { OpenOptions } from "../types.js"
import type { SlotGrant } from "./grant.js"
import type { CanonicalOfd, SlotInstallOptions } from "./ofd.js"
import type { FsContextTable } from "./process-table.js"

interface FifoInstall {
  readonly file: VfsOpenFile
  readonly options: OpenOptions
  /** Live context whose root can supply a new pipe, including for an unpublished child. */
  readonly context: number
  readonly nonBlock: boolean
  readonly cloexec: boolean
  readonly signal: AbortSignal
  readonly authorize?: () => SlotGrant
  commit(ofd: CanonicalOfd, options: SlotInstallOptions): number
}

/** Transfer the inode to the FIFO table, then the returned description to exactly one slot. */
export async function installFifo(table: FsContextTable, request: FifoInstall): Promise<number> {
  let grant: SlotGrant | undefined
  let open: typeof import("./fifo-open.js")
  let fifos: Awaited<ReturnType<FsContextTable["fifos"]>>
  try {
    grant = request.authorize?.()
    ;[open, fifos] = await Promise.all([import("./fifo-open.js"), table.fifos()])
  } catch (error) {
    await request.file.close({ skipPosixRelease: true }).catch(() => {})
    throw error
  }
  const ofd = await open.openFifoDescription({ ...request, table: fifos })
  try {
    return request.commit(ofd, open.fifoInstallOptions(ofd, grant, request.cloexec))
  } catch (error) {
    await ofd.drop().catch(() => {})
    throw error
  }
}
