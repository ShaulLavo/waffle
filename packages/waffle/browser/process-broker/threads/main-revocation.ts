import { wakeWorkerProcess } from "../../../proc/owner/worker-transport.js"
import { MAIN_THREAD_ID } from "../../../proc/directory/arbiter.js"
import type { ImageHost, RuntimeChild } from "../image-records.js"
import type { ThreadAttachmentEpoch } from "./attachments.js"

/** The initial thread of a process image, the only thread attached in a non-threaded image. */
export const MAIN_THREAD = Object.freeze({ tid: MAIN_THREAD_ID })

/**
 * The exec import sleeps on the directory sequence, not the image's park word.
 * Once its lane is revoked the caller can unwind without a success reply. WebKit
 * can otherwise keep a terminated Worker asleep and never deliver its exit proof.
 */
export async function settleExecLane(child: RuntimeChild, revoked: Promise<void>): Promise<void> {
  await revoked
  wakeWorkerProcess(child.transport)
}

/** A lost ring release needs PID revocation. Exec cannot carry that debt into a new image. */
export function lostImageReleases(host: ImageHost, child: RuntimeChild, tid: number): void {
  const pid = child.context.pid
  if (child.replacing) host.signalStop(pid)
  host.report(
    new Error(
      `thread ${tid} of process ${pid} stopped inside its lane's releases. Process exit releases the remaining pipe references.`,
    ),
  )
}

/** The revocation state a process image keeps for its main thread's attachments. */
export interface MainRevocationState {
  readonly attachments?: ThreadAttachmentEpoch
  /** The main thread's revocation settlement, once started; `revoked` once it settled. */
  revocation?: Promise<void>
  /** A provider's synchronous refusal of that revocation, rethrown to the registered revoker. */
  revocationRefusal?: { readonly error: unknown }
  revoked?: boolean
}

/**
 * Revoke the main image's attachments (socket lane, filesystem lane, owner area, park wake).
 * Every call returns the one settlement, which the image fence and the physical stop join.
 */
export function revokeMainAttachments(image: MainRevocationState): Promise<void> | undefined {
  try {
    revokeMainAttachmentsNow(image)
  } catch {
    // The settlement carries the refusal to the fence and the stop that join it.
  }
  return image.revocation
}

/**
 * Start the revocation, or join the one already started. A provider's synchronous refusal is
 * rethrown to every caller, whichever started it, so the registered revocation fails.
 */
export function revokeMainAttachmentsNow(image: MainRevocationState): void {
  const attachments = image.attachments
  if (!image.revocation && attachments) image.revocation = startRevocation(image, attachments)
  if (image.revocationRefusal) throw image.revocationRefusal.error
}

function startRevocation(
  image: MainRevocationState,
  attachments: ThreadAttachmentEpoch,
): Promise<void> {
  let settlement: Promise<void>
  try {
    settlement = attachments.revoke(MAIN_THREAD)
  } catch (error) {
    image.revocationRefusal = { error }
    settlement = attachments.revoke(MAIN_THREAD)
  }
  const revocation = settlement.then(() => {
    image.revoked = true
  })
  // A failed step fails the fence and the stop that join it.
  revocation.catch(() => {})
  return revocation
}
