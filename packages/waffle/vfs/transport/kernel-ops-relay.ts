import { Errno, VfsErrnoError } from "../errno.js";
import type { ProcessFdTable } from "../kernel/ofd.js";
import { OfdResourceKind } from "../kernel/ofd-resource-kind.js";
import { SlotAccess } from "../kernel/slot-table.js";
import type { RelayReply, RelayTarget } from "../worker/pipe-ring-relay.js";
import { EndpointIoOp } from "./lane-layout.js";

/** The kernel's endpoint relay, loaded on its first use. */
export interface EndpointRelayServer {
  serve(
    target: RelayTarget,
    op: number,
    request: Uint8Array,
    count: number,
    reply: Uint8Array,
  ): Promise<RelayReply>;
}

/** The access an `ENDPOINT_IO` operation needs from a slot of the description. */
function relayAccess(op: number): number {
  if (op === EndpointIoOp.READ) return SlotAccess.READ;
  if (op === EndpointIoOp.WRITE) return SlotAccess.WRITE;
  return 0;
}

/**
 * Serve `ENDPOINT_IO` for a lane of the process `fds` belongs to: one transfer on the held pipe
 * end with slot description id `descId`. The end stays pinned while its pipe is mapped, so a close
 * that races the transfer leaves the release to the kernel until the transfer is done (T-I8).
 */
export async function serveEndpointIo(
  fds: ProcessFdTable,
  relay: (() => Promise<EndpointRelayServer>) | undefined,
  request: { readonly flags: number; readonly arg0: bigint; readonly arg1: bigint },
  payload: Uint8Array,
  reply: Uint8Array,
): Promise<RelayReply> {
  const op = request.flags;
  const held = fds.heldRing(Number(BigInt.asUintN(32, request.arg0)), relayAccess(op));
  const resource = held?.ofd.resource;
  if (!held || !relay || resource?.kind !== OfdResourceKind.PIPE_END) {
    throw new VfsErrnoError(Errno.ENOTSUP, "The kernel does not relay this endpoint");
  }
  const target = {
    ring: held.ring,
    direction: resource.direction,
    descriptionId: held.ofd.id,
  };
  held.ofd.pinIo();
  try {
    const server = await relay();
    return await server.serve(target, op, payload, Number(request.arg1), reply);
  } finally {
    await held.ofd.unpinIo();
  }
}
