import { NodeKinds } from "../../core/node-kinds.ts"
import { ENDPOINT_RESOURCE } from "../../core/slot-kind.ts"
import { SyntheticKind } from "../../core/synthetic-names.ts"
import { objectFreeze } from "../intrinsics/core.ts"

/**
 * The `kind` of a spawn resource: as the child's request names it, as the owner commits it, as
 * its shared attachment entry carries it, and as a staged descriptor slot or worker token holds it.
 */
export const ResourceKind = objectFreeze({
  VFS: "vfs",
  SOCKET: NodeKinds.SOCKET,
  /** A kernel-backed endpoint carried by its kernel slot, such as another lane's pipe end. */
  ENDPOINT: ENDPOINT_RESOURCE,
  PIPE: NodeKinds.PIPE,
  TTY: "tty",
  /** A synthetic `/etc` file (core/synthetic-files.ts). */
  SYNTHETIC_FILE: SyntheticKind.SYNTHETIC_FILE,
  PLAIN: "plain",
  PLAIN_ATTACHED: "plain-attached",
  UNTRANSFERABLE: "untransferable",
  VFS_STAGED: "vfs-staged",
  NULL_DEVICE_STAGED: "null-device-staged",
  SYNTHETIC_FILE_STAGED: "synthetic-file-staged",
  DROPPED: "dropped",
})
