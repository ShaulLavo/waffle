import { NodeKinds } from "../../core/node-kinds.js"
import { OpenAccess } from "../../core/open-access.js"
import { PipeDirection } from "../../core/slot-kind.js"
import type { VfsOpenFile } from "../ofd.js"
import type { CallerContext, PathStat } from "../types.js"
import type { CanonicalOfd, CanonicalOfdResource } from "./ofd.js"
import { OfdResourceKind } from "./ofd-resource-kind.js"
import { STATUS_FLAG_APPEND, STATUS_FLAG_NONBLOCK, STATUS_FLAG_SYNC } from "./slot-table.js"

const STATUS_FLAG_RDONLY = 0x0
const STATUS_FLAG_WRONLY = 0x1
const STATUS_FLAG_RDWR = 0x2

function accessStatusBits(ofd: CanonicalOfd): number {
  const res = ofd.resource
  if (res.kind === OfdResourceKind.PIPE_END && res.fifo?.access === OpenAccess.READWRITE) {
    return STATUS_FLAG_RDWR
  }
  if (res.kind === OfdResourceKind.PIPE_END) {
    return res.direction === PipeDirection.READ ? STATUS_FLAG_RDONLY : STATUS_FLAG_WRONLY
  }
  if (res.kind !== OfdResourceKind.VFS) return STATUS_FLAG_RDWR
  if (res.file.access === OpenAccess.READ) return STATUS_FLAG_RDONLY
  if (res.file.access === OpenAccess.WRITE) return STATUS_FLAG_WRONLY
  return STATUS_FLAG_RDWR
}

/** The access and mutable status flags returned by F_GETFL. */
export function statusFlags(ofd: CanonicalOfd): number {
  let flags = accessStatusBits(ofd)
  if (ofd.nonBlock) flags |= STATUS_FLAG_NONBLOCK
  if (ofd.resource.kind === OfdResourceKind.VFS) {
    if (ofd.resource.file.append) flags |= STATUS_FLAG_APPEND
    if (ofd.resource.file.syncOnWrite) flags |= STATUS_FLAG_SYNC
  }
  return flags
}

/** The inode a description stats as: its file, or a FIFO end's FIFO, which its node retains. */
export function statedFile(resource: CanonicalOfdResource): VfsOpenFile | undefined {
  if (resource.kind === OfdResourceKind.VFS) return resource.file
  if (resource.kind === OfdResourceKind.PIPE_END) return resource.fifo?.node.inode
  return undefined
}

/** Endpoints without an inode report the description's identity and the caller's credentials. */
export function endpointStat(ofd: CanonicalOfd, caller: CallerContext): PathStat {
  const kind: PathStat["kind"] =
    ofd.resource.kind === OfdResourceKind.SOCKET_END ? NodeKinds.SOCKET : NodeKinds.FIFO
  const mode = 0o600
  const now = BigInt(Date.now()) * 1_000_000n
  return {
    ino: ofd.id,
    dev: 0n,
    kind,
    mode,
    uid: caller.uid,
    gid: caller.gid,
    nlink: 1n,
    size: 0n,
    blocks: 0n,
    atimeNs: now,
    mtimeNs: now,
    ctimeNs: now,
    version: { file: ofd.label, entry: "", content: "0", metadata: "0" },
  }
}
