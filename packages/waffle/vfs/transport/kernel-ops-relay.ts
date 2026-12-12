import { Errno, VfsErrnoError } from "../errno.js"
import type { CanonicalOfd, DescriptorBorrow, ProcessFdTable } from "../kernel/ofd.js"
import { OfdResourceKind } from "../kernel/ofd-resource-kind.js"
import {
  RIGHT_FD_READ,
  RIGHT_FD_SEEK,
  RIGHT_FD_TELL,
  RIGHT_FD_WRITE,
  RIGHT_POLL_FD_READWRITE,
} from "../../core/rights.js"
import { syntheticFileFromCode, syntheticFileLength } from "../../core/synthetic-files.js"
import { objectFreeze } from "../../proc/intrinsics/core.ts"
import type { CursorRelayTarget } from "../worker/cursor-relay.js"
import type { PipeRelayTarget, RelayReply } from "../worker/pipe-ring-relay.js"
import { ENDPOINT_POLL_NBYTES_SHIFT, EndpointIoOp, EndpointReadiness } from "./lane-layout.js"
import { PipeDirection } from "../../core/slot-kind.js"
import type { FifoEnd } from "../kernel/fifo.js"

/** What a relayed operation reaches: a held pipe end's ring, or a synthetic file's cursor. */
export const RelayTargetKind = objectFreeze({ PIPE: "pipe", CURSOR: "cursor" } as const)

type RelayTarget =
  | ({ readonly kind: typeof RelayTargetKind.PIPE } & PipeRelayTarget)
  | ({ readonly kind: typeof RelayTargetKind.CURSOR } & CursorRelayTarget)

/** The kernel's endpoint relay, each part loaded on its first use. */
export interface EndpointRelayServer {
  /** One operation on `target`: `arg` is the request's `arg1`. */
  serve(
    target: RelayTarget,
    op: number,
    request: Uint8Array,
    arg: bigint,
    reply: Uint8Array,
  ): Promise<RelayReply>
}

/** The WASI right an `ENDPOINT_IO` operation needs in the caller's slot grant. */
function relayRight(op: number): { readonly right: bigint; readonly anyOf: boolean } {
  if (op === EndpointIoOp.READ) return { right: RIGHT_FD_READ, anyOf: false }
  if (op === EndpointIoOp.WRITE) return { right: RIGHT_FD_WRITE, anyOf: false }
  if (op === EndpointIoOp.POLL) return { right: RIGHT_POLL_FD_READWRITE, anyOf: false }
  if (op === EndpointIoOp.SEEK) return { right: RIGHT_FD_SEEK, anyOf: false }
  // Reading the offset is a seek by 0 from the cursor: either right authorizes it, as in `fd_seek`.
  if (op === EndpointIoOp.TELL) return { right: RIGHT_FD_TELL | RIGHT_FD_SEEK, anyOf: true }
  throw new VfsErrnoError(Errno.EINVAL, `Unknown relay op ${op}`)
}

function unrelayed(): VfsErrnoError {
  return new VfsErrnoError(Errno.ENOTSUP, "The kernel does not relay this endpoint")
}

interface EndpointIoRequest {
  readonly flags: number
  readonly arg0: bigint
  readonly arg1: bigint
  readonly arg2: bigint
}

/**
 * Serve `ENDPOINT_IO` for a lane of the process `fds` belongs to: one operation on the endpoint the
 * caller's slot `fd` binds at `incarnation`, authorized by that slot's exact grant.
 */
export async function serveEndpointIo(
  fds: ProcessFdTable,
  relay: (() => Promise<EndpointRelayServer>) | undefined,
  request: EndpointIoRequest,
  payload: Uint8Array,
  reply: Uint8Array,
  call: DescriptorBorrow,
): Promise<RelayReply> {
  const fd = Number(BigInt.asUintN(32, request.arg0))
  const incarnation = Number(BigInt.asUintN(32, request.arg2))
  const access = relayRight(request.flags)
  const entry = fds.require(fd, undefined, call)
  if (incarnation !== 0 && entry.slotIncarnation !== incarnation) {
    if (call.lookup(fd)) throw new VfsErrnoError(Errno.ESTALE, "Relay selection changed")
    throw new VfsErrnoError(Errno.EBADF, "Stale relay endpoint")
  }
  fds.requireWasiRight(entry, access.right, access.anyOf)
  const cursor = fds.heldCursor(entry.ofd)
  if (cursor) return serveCursorIo(cursor, relay, request, payload, reply)
  const fifo = fds.heldFifo(entry.ofd)
  if (fifo) return serveFifoIo(fifo, relay, request, payload, reply)
  const held = fds.heldRing(entry.ofd)
  return servePipeIo(held, relay, request, payload, reply)
}

/** A synthetic file's offset holds no reference to release, so its operations pin nothing. */
async function serveCursorIo(
  held: NonNullable<ReturnType<ProcessFdTable["heldCursor"]>>,
  relay: (() => Promise<EndpointRelayServer>) | undefined,
  request: EndpointIoRequest,
  payload: Uint8Array,
  reply: Uint8Array,
): Promise<RelayReply> {
  const file = syntheticFileFromCode(held.unit)
  if (!relay || file === undefined) throw unrelayed()
  const target = {
    kind: RelayTargetKind.CURSOR,
    cursor: held.cursor.id,
    installer: held.cursor.installer,
    length: syntheticFileLength(file),
    descriptionId: held.ofd.id,
    open: () => !held.ofd.isClosed,
  }
  return (await relay()).serve(target, request.flags, payload, request.arg1, reply)
}

/**
 * A held pipe end stays pinned while its pipe is mapped, so a close that races the transfer leaves
 * the release to the kernel until the transfer is done (T-I8).
 */
async function servePipeIo(
  held: ReturnType<ProcessFdTable["heldRing"]>,
  relay: (() => Promise<EndpointRelayServer>) | undefined,
  request: EndpointIoRequest,
  payload: Uint8Array,
  reply: Uint8Array,
): Promise<RelayReply> {
  const resource = held?.ofd.resource
  if (!held || !relay || resource?.kind !== OfdResourceKind.PIPE_END) throw unrelayed()
  const target = {
    kind: RelayTargetKind.PIPE,
    ring: held.ring,
    direction: resource.direction,
    user: held.holdId,
    installer: held.installer,
  }
  held.ofd.pinIo()
  try {
    const server = await relay()
    return await server.serve(target, request.flags, payload, request.arg1, reply)
  } finally {
    await held.ofd.unpinIo()
  }
}

/** The direction a relayed operation on a FIFO end moves bytes in; a poll looks both ways. */
function fifoDirections(op: number): readonly PipeDirection[] {
  if (op === EndpointIoOp.READ) return [PipeDirection.READ]
  if (op === EndpointIoOp.WRITE) return [PipeDirection.WRITE]
  if (op === EndpointIoOp.POLL) return [PipeDirection.READ, PipeDirection.WRITE]
  throw new VfsErrnoError(Errno.EINVAL, `A FIFO end does not serve relay op ${op}`)
}

/**
 * A FIFO end's operations go to the ring of the direction they move bytes in, on the pipe its node
 * adopted. A poll of an `O_RDWR` end reads its read ring and adds the write ring's writability; a
 * nonblocking reader that opened alone sees no hangup until a writer arrives.
 */
async function serveFifoIo(
  held: { readonly ofd: CanonicalOfd; readonly fifo: FifoEnd },
  relay: (() => Promise<EndpointRelayServer>) | undefined,
  request: EndpointIoRequest,
  payload: Uint8Array,
  reply: Uint8Array,
): Promise<RelayReply> {
  if (!relay) throw unrelayed()
  const { ofd, fifo } = held
  const directions = fifoDirections(request.flags).filter(
    (direction) => fifo.ring(direction) !== undefined,
  )
  if (directions.length === 0) {
    throw new VfsErrnoError(Errno.EBADF, "The FIFO end cannot move that way")
  }
  ofd.pinIo()
  try {
    const server = await relay()
    const serve = (direction: PipeDirection) =>
      server.serve(
        {
          kind: RelayTargetKind.PIPE,
          ring: fifo.ring(direction)!,
          direction,
          user: fifo.mappingUser,
          adopted: true,
          writerOpen: () => fifo.node.present(PipeDirection.WRITE),
        },
        request.flags,
        payload,
        request.arg1,
        reply,
      )
    const first = await serve(directions[0]!)
    if (request.flags !== EndpointIoOp.POLL) return first
    let res = first.res
    if (directions.length > 1) {
      const written = await serve(directions[1]!)
      res |= written.res & BigInt(EndpointReadiness.WRITABLE)
    }
    if (fifo.hidesHangup()) res &= ~BigInt(EndpointReadiness.HANGUP)
    // Linux's `pipe_poll`: readable only with bytes buffered; end of file shows as a hangup alone.
    if (res >> ENDPOINT_POLL_NBYTES_SHIFT === 0n) res &= ~BigInt(EndpointReadiness.READABLE)
    return { res, replyBytes: 0 }
  } finally {
    await ofd.unpinIo()
  }
}
