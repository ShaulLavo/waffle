// The kernel half of a FIFO open: the engine resolved and authorized the name and returned the
// FIFO's inode (`OpenOptions.fifo`), and the FIFO table registers the end, parks it until a partner
// arrives when the rules say so, and hands back the end the new description holds.
import { OpenAccess } from "../../core/open-access.js";
import { Errno, VfsErrnoError } from "../errno.js";
import type { FifoAccess, FifoEnd, FifoTable } from "../kernel/fifo.js";
import { pipeEndpointId } from "../kernel/endpoint-resource.js";
import { UNRESTRICTED_GRANT, type SlotGrant } from "../kernel/grant.js";
import { CanonicalOfd, endpointInstallOptions, type SlotInstallOptions } from "../kernel/ofd.js";
import { OfdResourceKind } from "../kernel/ofd-resource-kind.js";
import type { VfsOpenFile } from "../ofd.js";
import type { OpenOptions } from "../types.js";

/** What a FIFO open needs beyond the inode the engine opened. */
export interface FifoOpenParams {
  readonly table: FifoTable;
  /** The FIFO's inode, opened with the FIFO intent: the table owns it from here on. */
  readonly file: VfsOpenFile;
  readonly options: OpenOptions;
  /** The opener's fs context. */
  readonly context: number;
  readonly nonBlock: boolean;
  readonly signal: AbortSignal;
}

/** The engine refuses `O_SEARCH` on anything but a directory, so a FIFO open never asks for it. */
function fifoAccess(access: OpenOptions["access"]): FifoAccess {
  if (access === OpenAccess.SEARCH) {
    throw new VfsErrnoError(Errno.ENOTDIR, "O_SEARCH requires a directory target");
  }
  return access;
}

/**
 * Open a FIFO end and return its new description. The description's last reference releases the
 * end's reservations once nothing pins it, through the node's one release.
 */
export async function openFifoDescription(params: FifoOpenParams): Promise<CanonicalOfd> {
  let access: FifoAccess;
  try {
    access = fifoAccess(params.options.access);
  } catch (error) {
    await params.file.close({ skipPosixRelease: true }).catch(() => {});
    throw error;
  }
  const end = await params.table.open(params.file, {
    access,
    nonBlock: params.nonBlock,
    opener: params.context,
    signal: params.signal,
  });
  const ofd: CanonicalOfd = new CanonicalOfd(fifoEndResource(end), {
    label: `fifo:${params.file.mountId}:${params.file.inode}`,
    nonBlock: params.nonBlock,
    onLastRef: () => end.release(ofd.whenUnpinned()),
  });
  return ofd;
}

function fifoEndResource(end: FifoEnd) {
  return {
    kind: OfdResourceKind.PIPE_END,
    endpointId: pipeEndpointId(end.kernelPipeId, end.direction),
    direction: end.direction,
    fifo: end,
  } as const;
}

/** A FIFO end's slot: the open's grant within what its access can serve, and their rights. */
export function fifoInstallOptions(
  ofd: CanonicalOfd,
  grant: SlotGrant | undefined,
  cloexec: boolean,
): SlotInstallOptions {
  return endpointInstallOptions(ofd.resource, grant ?? UNRESTRICTED_GRANT, cloexec);
}
