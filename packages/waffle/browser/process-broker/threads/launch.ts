import { ProcessErrno, ProcessError } from "../../../proc/types.js"
import { serializeOutcome } from "../../../proc/outcome.js"
import { GroupPlan, type RuntimeReservations } from "../../../memory/reservations.js"
import { AliasAdmission } from "../../../memory/shared-guest-phases.js"
import type { ThreadLaunchPayload } from "../../../proc/owner/thread-spawns.ts"
import type { GuestOperationBinding } from "../../operations/protocol.js"
import type { WorkerProcessMessage } from "../../../proc/worker-client.js"
import { WORKER_PROCESS_MESSAGE } from "../../../proc/owner/worker-transport.js"
import type { WorkerPipeBroker } from "../../../proc/worker-pipes.js"
import type { RuntimeHostIdentity } from "../../process-context.js"
import { processStartRecord } from "../../process-start.js"
import type { RuntimeWorkerMessage, RuntimeWorkerRequest } from "../../worker/contracts.js"
import { OutputStream, WorkerMessageType } from "../../worker/message-types.js"
import { WorkerLifetimeType } from "../../../core/worker-exit-lock.js"
import { claimBootstrapCapabilities } from "../bootstrap-claims.js"
import type { ProcessFilesystem } from "../contracts.js"
import type { ProcessOwnerChannel } from "../process-owner.js"
import type {
  ImageHost,
  RuntimeChild,
  SharedGuestImages,
  ThreadImageRecord,
} from "../image-records.js"
import type { ProcessEgress } from "../network-egress.js"
import type { SocketLaneManager } from "../socket-lanes.js"
import type { TerminalOutputs } from "../terminal-outputs.js"
import {
  AttachmentName,
  DetachWitness,
  filesystemAttachment,
  ownerAttachment,
  parkAttachment,
  socketAttachment,
  waitAttachment,
  type AttachedThread,
  type PostedAttachments,
  type ThreadAttachmentProvider,
} from "./attachments.js"
import {
  allocateThreadImageBuffers,
  registerOwnerWithThreadPark,
  type ThreadParkManager,
} from "./park.js"
import { lostImageReleases, revokeMainAttachments, settleExecLane } from "./main-revocation.js"
import { WorkerImage } from "../worker-image.js"
import type { ReadyWorkerPool } from "../worker-pool.js"
import { ProcessThreadImages, type BuiltThreadImage } from "./images.js"

// The page's thread component: it builds each secondary thread image of a threaded process
// through the same image steps as the process's main image (the shared alias guest plan, the
// epoch's attachments and the one Worker entry), and stops it on its own return or with its
// process. Loaded on the first `thread-spawn`.

/** What the thread component borrows from `ProcessImages` and its broker. */
export interface ThreadLaunchHost {
  readonly reservations: RuntimeReservations
  readonly threadParks: ThreadParkManager
  readonly socketLanes: SocketLaneManager
  /** The page-owned outbound records: each image runs with its process's. */
  readonly egress: Pick<ProcessEgress, "of" | "acceptImage">
  readonly filesystem: ProcessFilesystem
  readonly workers: ReadyWorkerPool
  readonly pipes: WorkerPipeBroker
  readonly terminalOutputs: TerminalOutputs
  readonly hostIdentity: RuntimeHostIdentity | null
  readonly images: ImageHost
  registerPark(pid: number, park: Int32Array): () => void
  /** The live main image of process `pid` the owner registered as `key`. */
  mainImage(pid: number, key: number): RuntimeChild | undefined
  /** The thread image `tid`'s operation diagnostics binding, when its process records one. */
  enrollOperations(main: RuntimeChild, tid: number): GuestOperationBinding | undefined
  /** A runtime-proc message one of `main`'s thread images sent for its process. */
  processMessage(main: RuntimeChild, record: ThreadImageRecord, data: WorkerProcessMessage): void
  /** A thread image claimed its process's exit or failure (`EXIT`, `ERROR`, `CLEANUP_ERROR`). */
  processEnded(main: RuntimeChild, data: ThreadProcessEnd): void
  /** A thread image's Worker failed outside guest code: its process fails. */
  processFailed(main: RuntimeChild, error: unknown): void
}

/** The messages by which a thread image reports that its process ended. */
export type ThreadProcessEnd = Extract<
  RuntimeWorkerMessage,
  {
    type:
      | typeof WorkerMessageType.EXIT
      | typeof WorkerMessageType.ERROR
      | typeof WorkerMessageType.CLEANUP_ERROR
  }
>

/** The runtime's thread component; `launch` answers every `THREAD_LAUNCH` of every process. */
export function createThreadImages(host: ThreadLaunchHost): ProcessThreadImages {
  return new ProcessThreadImages(
    { build: (payload) => buildThreadImage(host, payload) },
    {
      threadReady: (key) => host.images.threadReady(key),
      threadFailed: (ticket) => host.images.threadFailed(ticket),
      report: (error) => host.images.report(error),
    },
  )
}

/**
 * Stop every thread image of `main`'s process, after the process's own stop started: their
 * Workers end and their aliases settle. Resolves once every alias stop started.
 */
export function stopThreadImages(host: ThreadLaunchHost, main: RuntimeChild): Promise<void>[] {
  const shared = main.sharedGuest
  if (!shared) return []
  return Array.from(shared.threads.values(), (record) => stopThreadImage(host, main, record))
}

/**
 * Finish each selected bootstrap before closing its peers. Start every revocation in
 * one turn, then join the stops. The caller remains parked on its own live lane.
 */
export async function stopExecSiblings(
  host: ThreadLaunchHost,
  main: RuntimeChild,
  caller: number,
  stopMain: () => Promise<void>,
): Promise<void> {
  const threads = Array.from(main.sharedGuest!.threads.values()).filter(
    (record) => record.ownerImage !== caller,
  )
  const includeMain = main.ownerImage !== caller
  const bootstraps = threads.map((record) => record.workerImage.settleBootstrap())
  if (includeMain) bootstraps.push(main.workerImage!.settleBootstrap())
  await Promise.all(bootstraps)
  if (includeMain) void revokeMainAttachments(main)
  for (const record of threads) record.revocation ??= revokeThread(main, record)
  const stops = threads.map((record) => stopThreadImage(host, main, record))
  if (includeMain) stops.push(stopMain())
  const results = await Promise.allSettled(stops)
  for (const result of results) if (result.status === "rejected") throw result.reason
}

async function buildThreadImage(
  host: ThreadLaunchHost,
  payload: ThreadLaunchPayload,
): Promise<BuiltThreadImage> {
  const main = host.mainImage(payload.pid, payload.mainImage)
  const shared = main?.sharedGuest
  if (!main || !shared?.launch || !main.attachments || main.stopping || shared.sealed)
    throw new ProcessError(ProcessErrno.AGAIN, "the thread's process image is gone")
  shared.threadAttachment ??= (name, thread) => threadAttachment(host, main, name, thread)
  const { backing } = shared
  const alias = backing.alias(payload.tid)
  const { ticket, memory, claim, threadPark } = admitThreadImage(host, main, payload, {
    alias,
    owner: backing.owner,
  })
  const record: ThreadImageRecord = {
    tid: payload.tid,
    spawnTicket: payload.ticket,
    creator: payload.creator,
    ticket,
    alias,
    workerImage: new WorkerImage(
      processStartRecord(main.context),
      memory,
      claim,
      main.context.outcome,
      host.pipes,
      { releasesLost: () => lostImageReleases(host.images, main, payload.tid) },
    ),
    threadPark,
    memory,
    claim,
    posted: false,
    started: Promise.withResolvers<boolean>(),
    stopped: Promise.withResolvers<void>(),
  }
  shared.threads.set(record.tid, record)
  let posted: PostedAttachments
  let key: number
  try {
    posted = main.attachments.attach({ tid: record.tid })
    // The owner attachment registered the image; without an owner it never launches.
    if (record.ownerImage === undefined)
      throw new ProcessError(ProcessErrno.AGAIN, "the thread's process has no owner")
    key = record.ownerImage
    record.output = host.terminalOutputs.open(main.identity.rootPid)
    record.workerImage.construct(
      host.workers,
      shared.launch.worker,
      () => ticket.launched(),
      undefined,
      (error) => host.images.report(error),
    )
  } catch (error) {
    abortThreadImage(host, main, record)
    throw error
  }
  return {
    key,
    admit: () => publishThreadImage(host, main, record, posted, payload.startArg),
    abort: () => abortThreadImage(host, main, record),
    started: record.started.promise,
    stopped: record.stopped.promise,
  }
}

/**
 * Charge the image's alias plan and allocate its control buffers. A refusal of either returns the
 * admission and aborts the alias, which no Worker received.
 */
function admitThreadImage(
  host: ThreadLaunchHost,
  main: RuntimeChild,
  payload: ThreadLaunchPayload,
  { alias, owner }: Pick<SharedGuestImages, "alias"> & Pick<SharedGuestImages["backing"], "owner">,
) {
  let ticket: ReturnType<RuntimeReservations["admit"]> | undefined
  try {
    ticket = host.reservations.admit({
      pid: payload.pid,
      executable: main.context.request.executable,
      guest: { kind: "shared-alias", alias, owner },
      group: GroupPlan.NONE,
      connection: true,
      controls: true,
    })
    return { ticket, ...allocateThreadImageBuffers(host.threadParks, payload.pid) }
  } catch (error) {
    ticket?.abort()
    alias.abortBeforeTransfer()
    throw error
  }
}

/** Post the thread image its start: from here its stop is its own return or its process's. */
function publishThreadImage(
  host: ThreadLaunchHost,
  main: RuntimeChild,
  record: ThreadImageRecord,
  posted: PostedAttachments,
  startArg: number,
): void {
  const shared = main.sharedGuest!
  const owner = posted[AttachmentName.OWNER] as
    | { readonly channel: ProcessOwnerChannel }
    | undefined
  const sibling = record.sibling!
  const request: RuntimeWorkerRequest = {
    ...shared.launch!.request,
    ...(owner ? { processOwner: owner.channel } : {}),
    hostIdentity: host.hostIdentity,
    memoryObservation: record.memory.buffer,
    controlGrant: record.ticket.control,
    ...claimBootstrapCapabilities(record.claim.buffer, {
      filesystem: sibling,
      runtimeProcess: main.transport,
      outcome: serializeOutcome(main.context.outcome),
    }),
    observation: main.context.observation,
    terminalOutput: record.output!.connection,
    socketLane: host.socketLanes.connectionOf(record.socketLane),
    parkLane: posted[AttachmentName.PARK] as SharedArrayBuffer,
    sharedMemory: record.alias.transfer().memory,
    threadEntry: { tid: record.tid, startArg },
  }
  const operations = host.enrollOperations(main, record.tid)
  if (operations) record.operationCapture = operations.captureId
  record.workerImage.publish(request, undefined, operations, {
    message: (data) => threadMessage(host, main, record, data),
    error: (event) => {
      event.preventDefault()
      host.processFailed(main, event.error ?? new Error(event.message))
    },
    publicationFailed: () => abortThreadImage(host, main, record),
  })
  record.posted = true
  host.socketLanes.publish(
    record.socketLane,
    false,
    sibling,
    record.ownerImage,
    host.egress.of(main.context.pid),
    record.threadPark,
  )
}

function threadMessage(
  host: ThreadLaunchHost,
  main: RuntimeChild,
  record: ThreadImageRecord,
  data: RuntimeWorkerMessage,
): void {
  switch (data.type) {
    case WorkerMessageType.THREAD_STARTED:
      record.started.resolve(true)
      return
    case WorkerMessageType.THREAD_RETURNED:
      if (data.error) host.images.report(new Error(`thread ${record.tid}: ${data.error}`))
      if (data.cleanupErrors?.length)
        host.images.report(new Error(`thread ${record.tid}: ${data.cleanupErrors.join("; ")}`))
      void stopThreadImage(host, main, record).catch((error) => host.images.report(error))
      return
    case WorkerMessageType.SHARED_CONTROL_ALLOCATION:
      record.workerImage.controlAllocated(data.buffer)
      return
    case WorkerMessageType.TERMINAL_OUTPUT:
      host.terminalOutputs.service(main.identity.rootPid)
      return
    case WorkerMessageType.OBSERVATION_ERROR:
      host.images.report(new Error(data.message))
      return
    case WORKER_PROCESS_MESSAGE:
      host.processMessage(main, record, data)
      return
    case WorkerMessageType.EXIT:
    case WorkerMessageType.ERROR:
    case WorkerMessageType.CLEANUP_ERROR:
      host.processEnded(main, data)
      return
    // WorkerImage observes lifetime and startup. Siblings share the process outcome,
    // cannot replace it and deliver output through the terminal buffer.
    case WorkerLifetimeType.REPORT:
    case WorkerMessageType.PHASE:
    case WorkerMessageType.DEFAULT_SIGNAL:
    case OutputStream.STDOUT:
    case OutputStream.STDERR:
      return
  }
}

/** A thread image whose start was never posted: release what it attached and its admission. */
function abortThreadImage(host: ThreadLaunchHost, main: RuntimeChild, record: ThreadImageRecord) {
  if (record.posted) return
  try {
    main.sharedGuest?.threads.delete(record.tid)
    const thread = { tid: record.tid }
    main.attachments?.detach(thread, DetachWitness.UNPOSTED)
    record.threadPark.abortUnposted()
    record.output?.retire()
    const terminated = record.workerImage.acquired
      ? record.workerImage.terminate(true, undefined, () => {})
      : undefined
    // An alias never launched aborts with its admission: no Worker was given its memory. A
    // launched alias may be held by its Worker, so it settles on the Worker's exit proof.
    if (record.ticket.admission === AliasAdmission.Admitted) {
      record.ticket.abort()
      record.alias.abortBeforeTransfer()
      terminated?.catch((error) => host.images.report(error))
      return
    }
    stopAbortedAlias(record, terminated).catch((error) => host.images.report(error))
  } finally {
    record.started.resolve(false)
    record.stopped.resolve()
  }
}

function stopAbortedAlias(
  record: ThreadImageRecord,
  terminated: Promise<void> | undefined,
): Promise<unknown> {
  return record.alias.stop({
    idle: () => {},
    terminate: async () => {
      await terminated
      if (!(await exitProof(record.workerImage)))
        throw new Error(`thread ${record.tid}'s Worker exit is unproven`)
    },
    cleanup: () => {},
  })
}

/**
 * Stop one thread image: revoke its attachments, end its Worker, and settle its alias once the
 * Worker's exit is proven. An unproven exit keeps the backing charged as debt.
 */
function stopThreadImage(
  host: ThreadLaunchHost,
  main: RuntimeChild,
  record: ThreadImageRecord,
): Promise<void> {
  record.stopping ??= stopThreadImageNow(host, main, record).finally(() => {
    main.sharedGuest?.threads.delete(record.tid)
    record.started.resolve(false)
    record.stopped.resolve()
  })
  return record.stopping
}

async function stopThreadImageNow(
  host: ThreadLaunchHost,
  main: RuntimeChild,
  record: ThreadImageRecord,
): Promise<void> {
  const thread = { tid: record.tid }
  // As main's stop does, an unstarted bootstrap is retired before any of its ports' peers close.
  if (!record.revocation) await record.workerImage.settleBootstrap()
  record.revocation ??= revokeThread(main, thread)
  // The revoked owner attachment closed the image to new claims: what it counted is drained.
  let retired = false
  await record.revocation.then(
    () => void (retired = true),
    (error) => host.images.report(error),
  )
  const drain =
    record.ownerImage === undefined
      ? undefined
      : host.images.processOwnerImageDrain(record.ownerImage, () => retired)
  let proven = false
  try {
    await record.alias.stop({
      idle: () => record.revocation!,
      terminate: async () => {
        // A thread that returned has no guest code left to unwind; one its process stops does.
        const returned = record.workerImage.guestEnded
        await record.workerImage.terminate(
          returned || main.replacing === true,
          undefined,
          () => host.images.signalStop(main.context.pid),
          drain,
        )
        if (record.ownerImage !== undefined)
          host.images.processOwnerImageStopSettled(record.ownerImage)
        proven = await exitProof(record.workerImage)
        if (!proven) throw new Error(`thread ${record.tid}'s Worker exit is unproven`)
        if (record.sibling) await host.filesystem.detachLane?.(record.sibling)
      },
      cleanup: () => {},
    })
  } finally {
    main.attachments?.detach(thread, proven ? DetachWitness.STOPPED : DetachWitness.UNPROVEN)
    record.output?.retire()
    host.terminalOutputs.service(main.identity.rootPid)
  }
}

function revokeThread(main: RuntimeChild, thread: AttachedThread): Promise<void> {
  try {
    return main.attachments?.revoke(thread) ?? Promise.resolve()
  } catch {
    // revoke records the joined settlement before rethrowing a synchronous refusal.
    return main.attachments!.revoke(thread)
  }
}

/** Whether the Worker's physical exit was proven; its `whenExited` settles once either way. */
function exitProof(image: WorkerImage): Promise<boolean> {
  const { observer } = image.detachExitObserver()
  const { promise, resolve } = Promise.withResolvers<boolean>()
  observer.whenExited(resolve)
  return promise
}

/**
 * The provider of `name` for a secondary thread of `main`'s process: its own park lane, wait
 * registration, socket lane, filesystem sibling lane and owner request area.
 */
function threadAttachment(
  host: ThreadLaunchHost,
  main: RuntimeChild,
  name: string,
  thread: AttachedThread,
): ThreadAttachmentProvider {
  const record = main.sharedGuest?.threads.get(thread.tid)
  if (!record) throw new ProcessError(ProcessErrno.AGAIN, "thread image is not being launched")
  const report = (error: unknown) => host.images.report(error)
  const pid = main.context.pid
  switch (name) {
    case AttachmentName.PARK:
      return parkAttachment(record.threadPark, (view) => host.registerPark(pid, view))
    case AttachmentName.WAIT:
      return waitAttachment(record.threadPark.sab, () => main.sharedGuest?.memory?.buffer, report)
    case AttachmentName.SOCKET:
      return socketAttachment(host.socketLanes, () => {
        record.socketLane = host.socketLanes.prepare(
          main.sharedGuest!.launch!,
          main.transport,
          main.filesystem,
        )
        return record.socketLane
      })
    case AttachmentName.FS:
      return filesystemAttachment(siblingLane(host, main, record), report)
    case AttachmentName.OWNER:
      return ownerAttachment({
        register: () => registerThreadOwner(host, main, record),
        retire: (key) => host.images.retireProcessOwnerImage(key),
        stopped: (key, proven) => host.images.processOwnerImageStopped(key, proven),
      })
    default:
      throw new ProcessError(ProcessErrno.AGAIN, `no thread attachment ${name}`)
  }
}

/** Resolve against this epoch only. Local thread numbers can collide with public task IDs. */
function creatorLane(main: RuntimeChild, key: number) {
  const shared = main.sharedGuest!
  if (main.ownerImage === key && shared.mainAttachGeneration !== undefined)
    return { laneId: main.filesystem.laneId, generation: shared.mainAttachGeneration }
  for (const thread of shared.threads.values()) {
    if (thread.ownerImage !== key || thread.stopping) continue
    const lane = thread.sibling
    if (lane?.attachGeneration !== undefined)
      return { laneId: lane.laneId, generation: lane.attachGeneration }
  }
  throw new ProcessError(ProcessErrno.AGAIN, "the thread's creator has no current filesystem lane")
}

/** A sibling shares its context. Only its lane is revoked, then unpinned after proof. */
function siblingLane(host: ThreadLaunchHost, main: RuntimeChild, record: ThreadImageRecord) {
  const filesystem = host.filesystem
  return {
    connect: () => {
      if (!filesystem.connectSibling)
        throw new ProcessError(ProcessErrno.AGAIN, "filesystem has no sibling lanes")
      const creator = creatorLane(main, record.creator)
      record.sibling = filesystem.connectSibling(
        main.filesystem,
        record.threadPark.vfsHold(),
        creator,
      )
      return record.sibling
    },
    revoke: () => {
      if (!record.posted || !record.sibling) return
      const revoked = filesystem.revokeLane?.(record.sibling)
      return main.replacing && revoked ? settleExecLane(main, revoked) : revoked
    },
    stopped: (proven: boolean) => {
      if (!record.posted && proven && record.sibling) void filesystem.detachLane?.(record.sibling)
    },
  }
}

/** Bind the spawn's reservation to this image with its own request area and park lane. */
function registerThreadOwner(
  host: ThreadLaunchHost,
  main: RuntimeChild,
  record: ThreadImageRecord,
) {
  const mainImage = main.ownerImage
  if (mainImage === undefined) return undefined
  const owner = registerOwnerWithThreadPark(record.threadPark, (extra) =>
    host.images.processOwnerImage(main.transport, record.sibling ?? main.filesystem, {
      ...extra,
      thread: { mainImage, ticket: record.spawnTicket, parkLane: record.threadPark.sab },
    }),
  )
  if (!owner) return undefined
  record.ownerImage = owner.key
  // A child the thread spawns takes the process's record, as one main spawns does.
  host.egress.acceptImage(owner.key, main.identity.pid)
  return owner
}
