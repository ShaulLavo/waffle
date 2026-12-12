import { expect } from "bun:test"
import { RIGHT_FD_READ, RIGHT_FD_WRITE } from "../../core/rights.js"
import { PipeDirection } from "../../core/slot-kind.js"
import { PipeController } from "../../proc/pipes.js"
import { Errno, VfsErrnoError } from "../../vfs/errno.js"
import { HeldEndpointKind, type EndpointHoldHooks } from "../../vfs/kernel/endpoint-holds.js"
import { KernelEndpointHolds } from "../../vfs/worker/kernel-endpoint-holds.js"
import { PageRequests } from "../../vfs/worker/page-request.js"
import { PipeRingEventType, type KernelEventSink } from "../../vfs/worker/protocol.js"
import { createKernelEnv } from "../helpers/authority-kernel-env.js"
import { ROOT_CALLER } from "../../vfs/types.js"

export const PARENT = 21

function servedPipe() {
  const pipe = new PipeController({ capacity: 64 })
  const reader = pipe.retain(PARENT, PipeDirection.READ)
  const writer = pipe.retain(PARENT, PipeDirection.WRITE)
  const faults: string[] = []
  const emit: KernelEventSink = (event) => {
    if (event.type === PipeRingEventType.REQUEST) page.answered(event.request, pipe.sharedHandle())
    if (event.type === PipeRingEventType.FAULT) faults.push(event.message)
  }
  const page = new PageRequests(() => emit)
  const relay = new KernelEndpointHolds(
    () => emit,
    () => true,
    page,
  )
  relay.serve()
  return { pipe, reader, writer, faults, relay, page }
}

export async function pipeFixture(
  cleanup: (() => Promise<void>)[],
  options: { late?: boolean; rejectRelease?: boolean; inheritReader?: boolean },
) {
  const { pipe, reader, writer, faults, relay, page } = servedPipe()
  const held = Promise.withResolvers<void>()
  const retiring = Promise.withResolvers<void>()
  const proceed = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const parentReleased = Promise.withResolvers<void>()
  const acquired: bigint[] = []
  const retired: bigint[] = []
  const children = new Set<number>()
  const hooks: EndpointHoldHooks = {
    holdsEndpoints: () => true,
    ended: (id) => relay.ended(id),
    async inherit(source, pid, holdId) {
      children.add(pid)
      if (!options.inheritReader && source.direction === PipeDirection.READ)
        throw new VfsErrnoError(Errno.EAGAIN, "refused reader")
      const ring = await relay.inherit(source, pid, holdId)
      acquired.push(holdId)
      held.resolve()
      if (options.late) await proceed.promise
      return ring
    },
    async retire(end) {
      if (end.kind !== HeldEndpointKind.PIPE_RING) return relay.retire(end)
      if (end.ring.pid === PARENT) {
        await relay.retire(end)
        parentReleased.resolve()
        return
      }
      retired.push(end.holdId)
      await end.unpinned
      retiring.resolve()
      await release.promise
      return relay.retire(end)
    },
  }
  const env = await createKernelEnv({ endpointHolds: hooks })
  cleanup.push(async () => {
    proceed.resolve()
    release.resolve()
    for (const pid of children) pipe.revoke(pid)
    reader.close()
    pipe.revoke(PARENT)
    page.stop()
    if (options.rejectRelease) {
      await expect(env.dispose()).rejects.toThrow("not served to the kernel")
      return
    }
    await env.dispose()
  })
  const table = env.processTable
  const caller = { ...ROOT_CALLER, contextKey: PARENT }
  const parent = env.attachGuest(caller).client
  const { kernel } = await env.attachAuthority()
  const source = table.requireProcess(PARENT).fds
  const [read, write] = source.installPipe({
    cloexec: true,
    readBase: RIGHT_FD_READ,
    writeBase: RIGHT_FD_WRITE,
    rings: [
      { ring: reader.kernelEndpoint.ring!, installer: PARENT },
      { ring: writer.kernelEndpoint.ring!, installer: PARENT },
    ],
  })
  writer.kernelEndpoint.hold!()
  const alias = source.dup(write)
  // The writer and its alias precede the refused reader in the clone.
  const moved = source.dup(read)
  source.close(read)
  const slots = parent.listSlots()
  async function afterHold() {
    await held.promise
    if (!options.rejectRelease) return
    relay.ended(acquired[0]!)
    page.stop()
  }
  return {
    env,
    afterHold,
    table,
    kernel,
    acquired,
    retired,
    faults,
    parent,
    slots,
    reader,
    parentReleased: parentReleased.promise,
    moved,
    write,
    alias,
    proceed: proceed.resolve,
    retiring: retiring.promise,
    release: release.resolve,
  }
}
