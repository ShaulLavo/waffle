import type { Readiness } from "../../core/descriptors.js"
import type { DescriptorControl } from "../../core/filesystem.js"
import { RelaySlotChanged, type EndpointRelay, type RelaySlot } from "../../core/relay/endpoint.js"
import type { VfsGuestClient } from "../transport/guest-client.js"
import { Errno } from "../errno.js"
import { STATUS_FLAG_NONBLOCK } from "../kernel/slot-table.js"
import {
  ENDPOINT_POLL_NBYTES_SHIFT,
  EndpointIoOp,
  EndpointReadiness,
  FcntlFdCmd,
  LANE_PAYLOAD_BYTES,
  VfsOpcode,
} from "../transport/lane-layout.js"
import { posixToWasiErrno } from "./errno-map.js"

/** The largest `whence` a `SEEK` request's one payload byte carries. */
const MAX_WHENCE = 0xff

function totalLength(chunks: readonly Uint8Array[]): number {
  let total = 0
  for (const chunk of chunks) total += chunk.byteLength
  return total
}

/** Copy `bytes` into `chunks` in order. */
function scatter(bytes: Uint8Array, chunks: readonly Uint8Array[]): void {
  let offset = 0
  for (const chunk of chunks) {
    if (offset >= bytes.byteLength) return
    const part = bytes.subarray(offset, offset + chunk.byteLength)
    chunk.set(part)
    offset += part.byteLength
  }
}

/** At most one lane payload of `chunks`, in order. */
function gather(chunks: readonly Uint8Array[]): Uint8Array {
  const bytes = new Uint8Array(Math.min(totalLength(chunks), LANE_PAYLOAD_BYTES))
  let offset = 0
  for (const chunk of chunks) {
    if (offset >= bytes.byteLength) break
    const part = chunk.subarray(0, bytes.byteLength - offset)
    bytes.set(part, offset)
    offset += part.byteLength
  }
  return bytes
}

/**
 * The kernel's endpoint relay over `client`'s lane, one `ENDPOINT_IO` per operation, naming the
 * slots `control` holds handles for. Only a lane that installs relayed pipe ends
 * (`installRelayedEndpoints`) or synthetic files (`installRelayedSyntheticEndpoints`) loads it.
 */
export function endpointRelayClient(
  client: VfsGuestClient,
  control: Pick<DescriptorControl, "inspectHandle">,
): EndpointRelay {
  const invoke = (
    op: EndpointIoOp,
    slot: RelaySlot,
    count: number | bigint,
    payload?: Uint8Array,
  ) => {
    const reply = client.invokeSync(
      VfsOpcode.ENDPOINT_IO,
      op,
      BigInt(slot.fd),
      BigInt.asUintN(64, BigInt(count)),
      BigInt(slot.incarnation),
      payload,
    )
    if (reply.errno === Errno.ESTALE && client.holdsDescriptor(slot.fd))
      throw new RelaySlotChanged()
    return reply
  }
  return {
    slotOf(handle) {
      const binding = control.inspectHandle(handle)
      const live = binding?.snapshot
      // Keep the incarnation the guest materialized, even when a blocked operation's
      // number is no longer live. The kernel compares it with the call's held entry.
      if (binding?.grant && client.holdsDescriptor(binding.kernelFd)) {
        return { fd: binding.kernelFd, incarnation: binding.grant.slotIncarnation }
      }
      return live && { fd: binding.kernelFd, incarnation: live.slotIncarnation }
    },
    tryRead(slot, chunks) {
      const count = Math.min(totalLength(chunks), LANE_PAYLOAD_BYTES)
      const reply = invoke(EndpointIoOp.READ, slot, count)
      if (reply.errno !== 0) return -posixToWasiErrno(reply.errno)
      const result = Number(BigInt.asIntN(64, reply.res))
      if (result > 0) scatter(reply.payload.subarray(0, result), chunks)
      return result
    },
    tryWrite(slot, chunks) {
      return result(invoke(EndpointIoOp.WRITE, slot, 0, gather(chunks)))
    },
    readiness(slot): Readiness {
      const reply = invoke(EndpointIoOp.POLL, slot, 0)
      if (reply.errno !== 0) {
        return {
          readable: false,
          writable: false,
          hangup: false,
          error: posixToWasiErrno(reply.errno),
        }
      }
      const bits = Number(BigInt.asUintN(8, reply.res))
      return {
        readable: (bits & EndpointReadiness.READABLE) !== 0,
        writable: (bits & EndpointReadiness.WRITABLE) !== 0,
        hangup: (bits & EndpointReadiness.HANGUP) !== 0,
        nbytes: Number(reply.res >> ENDPOINT_POLL_NBYTES_SHIFT),
      }
    },
    nonBlocking(slot) {
      // The shared slot table publishes the description's flags; a lane without one asks.
      const live = client.readSlot(slot.fd)
      if (live)
        return (
          (slot.incarnation === 0 || live.slotIncarnation === slot.incarnation) && live.nonBlock
        )
      try {
        const flags = client.fcntlFdSync(slot.fd, FcntlFdCmd.F_GETFL, 0n, slot.incarnation)
        return (Number(flags) & STATUS_FLAG_NONBLOCK) !== 0
      } catch {
        // The transfer names the slot too, and fails as the slot does.
        return false
      }
    },
    claim(slot, requested) {
      return result(invoke(EndpointIoOp.READ, slot, requested))
    },
    seek(slot, delta, whence) {
      // No whence is that large, and one byte would carry a truncated one the kernel accepts.
      if (!Number.isInteger(whence) || whence < 0 || whence > MAX_WHENCE) {
        return -posixToWasiErrno(Errno.EINVAL)
      }
      const reply = invoke(EndpointIoOp.SEEK, slot, delta, Uint8Array.of(whence))
      return reply.errno === 0 ? BigInt.asIntN(64, reply.res) : -posixToWasiErrno(reply.errno)
    },
    tell(slot) {
      const reply = invoke(EndpointIoOp.TELL, slot, 0)
      return reply.errno === 0 ? BigInt.asIntN(64, reply.res) : -posixToWasiErrno(reply.errno)
    },
  }
}

/** A reply's `res` as a count or offset that fits a number, or its negative WASI errno. */
function result(reply: { readonly errno: number; readonly res: bigint }): number {
  return reply.errno === 0 ? Number(BigInt.asIntN(64, reply.res)) : -posixToWasiErrno(reply.errno)
}
