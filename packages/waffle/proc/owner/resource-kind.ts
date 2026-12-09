import { NodeKinds } from "../../core/node-kinds.ts";
import { objectFreeze } from "../intrinsics/core.ts";

/**
 * The `kind` of a spawn resource: as the child's request names it, as the owner commits it, as
 * its shared attachment entry carries it, and as a staged descriptor slot or worker token holds it.
 */
export const ResourceKind = objectFreeze({
  VFS: "vfs",
  SOCKET: NodeKinds.SOCKET,
  PIPE: NodeKinds.PIPE,
  TTY: "tty",
  MACHINE_ID_FILE: "machine-id-file",
  PLAIN: "plain",
  PLAIN_ATTACHED: "plain-attached",
  UNTRANSFERABLE: "untransferable",
  VFS_STAGED: "vfs-staged",
  NULL_DEVICE_STAGED: "null-device-staged",
  MACHINE_ID_STAGED: "machine-id-staged",
  DROPPED: "dropped",
});
