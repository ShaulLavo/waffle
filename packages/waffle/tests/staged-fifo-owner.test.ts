import { RIGHT_FD_READ, RIGHT_FD_WRITE } from "../core/rights.js"
import {
  setSignalDisposition,
  SignalDisposition,
  signalPending,
  takeSignal,
} from "../proc/signals.js"
import { directoryState, releaseDirectoryStampUnit } from "../proc/directory.js"
import { open } from "./fixtures/staged-fifo.js"
import { expect, test } from "bun:test"
import { OpenAccess } from "../core/open-access.js"
import { ESRCH } from "../core/control/errno.js"
import { Signal } from "../proc/types.js"
import { OwnerControlType, OwnerPageType } from "../proc/owner/message-types.js"
import { ROOT_CALLER } from "../vfs/types.js"
import { FifoPage } from "./fixtures/fifo-page.js"
import { createExactOwnerHarness, exactRootSpawnRequest } from "./fixtures/exact-owner.js"
import { readAdmission } from "./fixtures/s2a2-harness.js"

for (const reason of ["retire", "root", "stop", "fatal"] as const) {
  test(`a claimed spawn unwinds its FIFO on ${reason} before the owner joins requests`, async () => {
    const page = new FifoPage()
    const parked = Promise.withResolvers<void>()
    const settled = Promise.withResolvers<void>()
    const refused: number[] = []
    page.onAbsent = () => parked.resolve()
    const h = await createExactOwnerHarness({
      fifoPipes: page,
      onMessage(message) {
        if (message.type === OwnerPageType.IMAGE_SETTLED) settled.resolve()
        if (message.type === OwnerPageType.REFUSED) refused.push(message.id)
      },
    })
    try {
      const { owner, rootTransport: root, parentVfs, engine, processTable } = h
      await engine.createFifoNode(
        new TextEncoder().encode("/p"),
        ROOT_CALLER,
        undefined,
        false,
        0o666,
      )
      const rootFd = await parentVfs.open("/", { access: OpenAccess.READ, directory: true })
      const stage = h.submitSpawn(
        exactRootSpawnRequest(rootFd, {
          stageActions: [
            {
              kind: "open",
              path: "/p",
              targetFd: 0,
              options: { access: OpenAccess.READ },
              cloexec: false,
              nonBlock: false,
            },
          ],
        }),
      )
      await parked.promise
      expect(readAdmission(root.directory).active).toBe(1n)
      if (reason === "stop") owner.stop()
      if (reason === "fatal")
        owner.handle({
          type: OwnerControlType.SIGNAL_PID,
          id: 2,
          root: 1,
          pid: root.pid,
          signal: Signal.SIGKILL,
        })
      if (reason === "root") owner.handle({ type: OwnerControlType.RELEASE_ROOT, key: 1 })
      if (reason === "retire") owner.handle({ type: OwnerControlType.RETIRE_IMAGE, key: 1 })
      expect(await stage).toBe(-ESRCH)
      if (reason === "retire") await settled.promise
      expect(readAdmission(root.directory).active).toBe(0n)
      expect((await processTable.fifos()).size).toBe(0)
      expect(page.released).toBe(1)
      expect(page.pipes.size).toBe(0)
      expect(h.payloads).toEqual([])
      expect(h.errors).toEqual([])
      expect(refused).toHaveLength(1)
    } finally {
      await h.dispose()
      page.dispose()
    }
  })
}

test("exact target reuse replaces the remapped file and keeps the parent's description intact", async () => {
  const page = new FifoPage()
  const h = await createExactOwnerHarness({ fifoPipes: page })
  try {
    const { parentVfs, processTable } = h
    const rootFd = await parentVfs.open("/", { access: OpenAccess.READ, directory: true })
    const file = await parentVfs.open("/old", { access: OpenAccess.READWRITE, create: true })
    await h.engine.createFifoNode(
      new TextEncoder().encode("/p"),
      ROOT_CALLER,
      undefined,
      false,
      0o666,
    )
    const request = exactRootSpawnRequest(rootFd)
    const parent = parentVfs.readSlot(file)!
    const result = await h.submitSpawn({
      ...request,
      bindings: request.bindings.concat({
        fd: 8,
        reference: 1,
        rightsBase: 0n,
        rightsInheriting: 0n,
      }),
      resources: request.resources.concat({ kind: "vfs", kernelFd: file, resource: "file" }),
      stageActions: [
        { ...open("/p", OpenAccess.READWRITE, 8), cloexec: true, nonBlock: true },
        { kind: "dup2", oldFd: 8, newFd: 0 },
      ],
    })
    expect(result).toBeGreaterThan(0)
    const payload = h.payloads[0]!
    const bindings = payload.transport.bindings
    expect(bindings.some((entry) => entry.fd === 8)).toBe(false)
    const binding = bindings.find((entry) => entry.fd === 0)!
    const target = payload.transport.resources[binding.reference] as { kernelFd: number }
    const slots = processTable.requireProcess(payload.contextKey).fds
    expect(slots.get(file)).toBeUndefined()
    const slot = slots.require(target.kernelFd)
    expect(slot.ofd.nonBlock).toBe(true)
    expect(slot.cloexec).toBe(false)
    expect(binding.rightsBase & (RIGHT_FD_READ | RIGHT_FD_WRITE)).toBe(
      RIGHT_FD_READ | RIGHT_FD_WRITE,
    )
    expect(binding.rightsBase).toBe(slot.grant.base)
    expect(binding.rightsInheriting).toBe(0n)
    expect(parentVfs.readSlot(file)?.descId).toBe(parent.descId)
    await processTable.exitProcess(payload.contextKey)
    releaseDirectoryStampUnit(payload.stamp)
    expect(page.released).toBe(2)
  } finally {
    await h.dispose()
    page.dispose()
  }
})

test("a handled signal cannot withdraw and replay a claimed FIFO spawn", async () => {
  const page = new FifoPage()
  const parked = Promise.withResolvers<void>()
  page.onAbsent = () => parked.resolve()
  const h = await createExactOwnerHarness({ fifoPipes: page })
  try {
    const { signalState } = directoryState(h.rootTransport).signals
    setSignalDisposition(signalState, Signal.SIGUSR1, SignalDisposition.HANDLE)
    await h.engine.createFifoNode(
      new TextEncoder().encode("/p"),
      ROOT_CALLER,
      undefined,
      false,
      0o666,
    )
    const root = await h.parentVfs.open("/", { access: OpenAccess.READ, directory: true })
    const id = h.requestLane.nextId
    const stage = h.submitSpawn(
      exactRootSpawnRequest(root, {
        stageActions: [
          {
            ...open("/once", OpenAccess.WRITE, 6),
            options: { access: OpenAccess.WRITE, create: true, exclusive: true },
          },
          open("/p", OpenAccess.READ),
        ],
      }),
    )
    await parked.promise
    await h.parentVfs.stat("/once")
    h.owner.handle({
      type: OwnerControlType.SIGNAL_PID,
      id: 2,
      root: 1,
      pid: h.rootTransport.pid,
      signal: Signal.SIGUSR1,
    })
    expect(signalPending(directoryState(h.rootTransport).signals)).toBe(true)
    // This is the same cancellation attempt a signalled spawn ticket makes before retrying.
    expect(h.requestLane.cancel(id)).toBe(false)
    const writer = await h.parentVfs.open("/p", { access: OpenAccess.WRITE })
    await h.parentVfs.closeFd(writer)
    expect(await stage).toBeGreaterThan(0)
    expect(h.payloads).toHaveLength(1)
    expect(takeSignal(signalState)).toBe(Signal.SIGUSR1)
    const payload = h.payloads[0]!
    await h.processTable.exitProcess(payload.contextKey)
    releaseDirectoryStampUnit(payload.stamp)
    expect(page.pipes.size).toBe(0)
  } finally {
    await h.dispose()
    page.dispose()
  }
})
