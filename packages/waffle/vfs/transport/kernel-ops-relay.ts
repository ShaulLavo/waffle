import { Errno, VfsErrnoError } from "../errno.js";
import type { ProcessFdTable } from "../kernel/ofd.js";
import { OfdResourceKind } from "../kernel/ofd-resource-kind.js";
import { RIGHT_FD_READ, RIGHT_FD_WRITE, RIGHT_POLL_FD_READWRITE } from "../../core/rights.js";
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

/** The WASI right an `ENDPOINT_IO` operation needs in the caller's slot grant. */
function relayRight(op: number): bigint {
  if (op === EndpointIoOp.READ) return RIGHT_FD_READ;
  if (op === EndpointIoOp.WRITE) return RIGHT_FD_WRITE;
  if (op === EndpointIoOp.POLL) return RIGHT_POLL_FD_READWRITE;
  throw new VfsErrnoError(Errno.EINVAL, `Unknown relay op ${op}`);
}

/**
 * Serve `ENDPOINT_IO` for a lane of the process `fds` belongs to: one transfer on the held pipe
 * end the caller's slot `fd` binds at `incarnation`, authorized by that slot's exact grant. The end
 * stays pinned while its pipe is mapped, so a close that races the transfer leaves the release to
 * the kernel until the transfer is done (T-I8).
 */
export async function serveEndpointIo(
  fds: ProcessFdTable,
  relay: (() => Promise<EndpointRelayServer>) | undefined,
  request: {
    readonly flags: number;
    readonly arg0: bigint;
    readonly arg1: bigint;
    readonly arg2: bigint;
  },
  payload: Uint8Array,
  reply: Uint8Array,
): Promise<RelayReply> {
  const op = request.flags;
  const held = fds.heldRing(
    Number(BigInt.asUintN(32, request.arg0)),
    Number(BigInt.asUintN(32, request.arg2)),
    relayRight(op),
  );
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
