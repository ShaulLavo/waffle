import { Errno, VfsErrnoError, isVfsErrnoError } from "../errno.js"
import type { VfsEngine } from "../engine.js"
import { retryStaleRevision } from "../walk-retry.js"
import { encodeEntryVersion } from "./codec.js"
import { LANE_PAYLOAD_BYTES } from "./lane-layout.js"

// A fused readFile opens one revision of a file and streams it to the guest in lane frames. A
// local read never fails ESTALE, so a revision that changes under the read is opened again
// before the first frame goes out and ends the reply short after.

export type FusedReadStream = Awaited<ReturnType<VfsEngine["openFusedReadStream"]>>

/** An open fused readFile: its stream, the encoded version header and the first chunk. */
export interface FusedOpening {
  readonly stream: FusedReadStream
  readonly header: Uint8Array
  readonly first: Uint8Array
}

/** The most bytes an encoded entry version takes. */
const FUSED_HEADER_BYTES = 1024

/**
 * Open a fused readFile and read its first chunk before any frame is sent. A local read never
 * fails ESTALE, so a revision that changed under that read is opened once more, and a second
 * change in a row is a read error.
 */
export async function openFusedFirstChunk(
  open: () => Promise<FusedReadStream>,
): Promise<FusedOpening> {
  try {
    return await retryStaleRevision(() => readFusedFirstChunk(open))
  } catch (err) {
    if (!isVfsErrnoError(err) || err.errno !== Errno.ESTALE) throw err
    throw new VfsErrnoError(Errno.EIO, "The file kept changing while it was read")
  }
}

async function readFusedFirstChunk(open: () => Promise<FusedReadStream>): Promise<FusedOpening> {
  const stream = await open()
  try {
    const headerBuf = new Uint8Array(FUSED_HEADER_BYTES)
    const headerLen = encodeEntryVersion(stream.version, headerBuf, 0)
    const first = new Uint8Array(Math.min(LANE_PAYLOAD_BYTES - headerLen, Number(stream.size)))
    const n = first.byteLength > 0 ? await stream.readChunk(first, 0n) : 0
    return { stream, header: headerBuf.subarray(0, headerLen), first: first.subarray(0, n) }
  } catch (err) {
    await stream.close()
    throw err
  }
}

/** Read a later chunk, or end the reply short (0) when the revision changed after frames went out. */
export async function readFusedChunkOrEnd(
  stream: FusedReadStream,
  into: Uint8Array,
  offset: number,
): Promise<number> {
  try {
    return await stream.readChunk(into, BigInt(offset))
  } catch (err) {
    if (isVfsErrnoError(err) && err.errno === Errno.ESTALE) return 0
    throw err
  }
}
