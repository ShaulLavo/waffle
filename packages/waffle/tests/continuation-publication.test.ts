import { expect, test } from "bun:test"
import { controlLoad, controlStore } from "../proc/control.js"
import {
  abortDirectoryFork,
  RowPublishKind,
  collectDirectoryJob,
  collectDirectoryProcess,
  confirmDirectoryProcess,
  directoryState,
  directoryWake,
  findDirectoryJob,
  findDirectoryProcess,
  idleDirectoryAdmission,
  publishReservedDirectoryRow,
  releaseDirectoryStampUnit,
  reserveDirectoryProcess,
  returnDirectoryProcess,
  settleDirectoryJobLifetimes,
} from "../proc/directory.js"
import { memoryPublisher, readMemoryPages } from "../proc/directory/memory-pages.js"
import {
  SigchldFlags,
  directoryRow,
  PROCESS_MEMORY_PAGES,
  NO_SIGCHLD_INFO,
} from "../proc/directory/admission.js"
import { ProcessIdentityAllocator } from "../proc/identity.js"
import { claimOutcome, readOutcome, selectOutcome } from "../proc/outcome.js"
import { reserveForkChild } from "../proc/owner/fork.js"
import {
  SignalDisposition,
  SignalMaskHow,
  blockedPendingSignals,
  changeSignalMask,
  requestSignal,
  setSignalDisposition,
  signalDisposition,
  signalMask,
} from "../proc/signals.js"
import {
  FIRST_IMAGE_GENERATION,
  JobLifetime,
  ProcessErrno,
  ProcessExitKind,
  Signal,
} from "../proc/types.js"
import { createWorkerProcessTransport } from "../proc/worker-client.js"

const exit = { kind: ProcessExitKind.EXITED, code: 7 } as const
const killed = { kind: ProcessExitKind.SIGNALED, code: Signal.SIGKILL } as const
const contextKey = 92

function reservation(lifetime: JobLifetime = JobLifetime.INDEPENDENT) {
  const root = createWorkerProcessTransport({ capacity: 6 })
  const { directory } = root
  const identities = new ProcessIdentityAllocator(root.identity)
  const job = identities.job()
  const parent = reserveDirectoryProcess(
    root,
    identities.pid(),
    root.pid,
    job,
    root.pid,
    undefined,
    true,
    lifetime,
  )
  const state = directoryState(parent)
  const child = reserveForkChild({ directory, identities })
  const publish = (
    hooks: {
      beforeObservation?: () => void
      beforePublish?: () => void
      failed?: () => boolean
    } = {},
  ) =>
    publishReservedDirectoryRow(
      parent,
      child.slot,
      child.pid,
      {
        kind: RowPublishKind.RESTORE,
        failed: hooks.failed ?? (() => false),
        beforeObservation: hooks.beforeObservation,
      },
      { contextKey, beforePublish: hooks.beforePublish },
    )

  function reapParent() {
    claimOutcome(state.signals.outcome, exit)
    returnDirectoryProcess(parent)
    confirmDirectoryProcess(parent)
    collectDirectoryProcess(parent)
  }

  function abort() {
    expect(findDirectoryProcess(root, child.pid)).toBeUndefined()
    expect(idleDirectoryAdmission(directory)).toBeUndefined()
    expect(abortDirectoryFork(child)).toBe(true)
    expect(abortDirectoryFork(child)).toBe(false)
    expect(releaseDirectoryStampUnit(child)).toBe(false)
    expect(idleDirectoryAdmission(directory)).toBeDefined()
  }
  const collect = () => collectDirectoryJob(directory, state.jobSlot, job)
  return { root, directory, parent, child, job, state, publish, reapParent, abort, collect }
}

test("exit-before: selection with an unpublished outcome undoes the join and wakes the waiter", () => {
  const f = reservation()
  const wake = directoryWake(f.directory)
  const beforeObservation = () => {
    expect(controlLoad(f.state.jobPending)).toBe(2)
    expect(selectOutcome(f.state.signals.outcome, exit)).toMatchObject(exit)
    expect(readOutcome(f.state.signals.outcome)).toBeNull()
  }
  const previous = Atomics.load(wake, 0)
  expect(() => f.publish({ beforeObservation })).toThrow(
    expect.objectContaining({ errno: ProcessErrno.SRCH }),
  )
  expect(Atomics.load(wake, 0)).not.toBe(previous)
  expect(controlLoad(f.state.jobPending)).toBe(1)
  expect(readOutcome(f.state.signals.outcome)).toBeNull()
  f.abort()
  f.reapParent()
  expect(f.collect()).toMatchObject(exit)
  expect(f.collect).toThrow(expect.objectContaining({ errno: ProcessErrno.CHILD }))
})

test("exit-before: the job waiter can collect the last decrement before the stamp settles", async () => {
  const f = reservation()
  const wake = directoryWake(f.directory)
  let waiter: Promise<unknown> | undefined
  const beforeObservation = () => {
    f.reapParent()
    expect(controlLoad(f.state.jobPending)).toBe(1)
    const blocked = Atomics.waitAsync(wake, 0, Atomics.load(wake, 0))
    if (!blocked.async) throw new Error("job waiter did not park")
    waiter = blocked.value.then(f.collect)
  }
  expect(() => f.publish({ beforeObservation })).toThrow(
    expect.objectContaining({ errno: ProcessErrno.SRCH }),
  )
  expect(await waiter).toMatchObject(exit)
  expect(findDirectoryJob(f.directory, f.job)).toBeUndefined()
  f.abort()
  expect(f.collect).toThrow(expect.objectContaining({ errno: ProcessErrno.CHILD }))
})

test("exit-after: parent collection forwards the hidden edge and leaves a live orphan", () => {
  const f = reservation()
  const published = f.publish({
    beforePublish: () => {
      expect(findDirectoryProcess(f.root, f.child.pid)).toBeUndefined()
      f.reapParent()
    },
  })
  expect(abortDirectoryFork(f.child)).toBe(false)
  const state = directoryState(published)
  expect(controlLoad(state.controlParent)).toBe(f.root.pid)
  expect(controlLoad(state.jobPending)).toBe(1)
  expect(controlLoad(state.context)).toBe(contextKey)
  expect(readOutcome(state.signals.outcome)).toBeNull()
  expect(releaseDirectoryStampUnit(published.stamp)).toBe(true)
  claimOutcome(state.signals.outcome, exit)
  returnDirectoryProcess(published)
  confirmDirectoryProcess(published)
  expect(f.collect()).toMatchObject(exit)
})

test("exit-after: closing job kills a hidden member on publication before a late failure can win", () => {
  const f = reservation(JobLifetime.CALLER_FATAL)
  let failed = false
  const published = f.publish({
    failed: () => failed,
    beforePublish() {
      claimOutcome(directoryState(f.root).signals.outcome, killed)
      settleDirectoryJobLifetimes(f.directory)
      expect(readOutcome(f.state.signals.outcome)).toMatchObject(killed)
      failed = true
    },
  })
  expect(readOutcome(directoryState(published).signals.outcome)).toMatchObject(killed)
  expect(releaseDirectoryStampUnit(published.stamp)).toBe(true)
})

test("a recorded restore failure vetoes publication only before the last hidden check", () => {
  const first = reservation()
  expect(() => first.publish({ failed: () => true })).toThrow(
    expect.objectContaining({ errno: ProcessErrno.AGAIN }),
  )
  expect(controlLoad(first.state.jobPending)).toBe(1)
  first.abort()

  const next = reservation()
  let failed = false
  const published = next.publish({
    failed: () => failed,
    beforePublish() {
      failed = true
    },
  })
  expect(readOutcome(directoryState(published).signals.outcome)).toMatchObject({
    kind: ProcessExitKind.EXITED,
    code: 126,
  })
  expect(releaseDirectoryStampUnit(published.stamp)).toBe(true)
})

test("a restored leader inherits the mask, actions and SIGCHLD flags with no pending delivery", () => {
  const f = reservation()
  const signal = Signal.SIGUSR1
  const mask = 1n << BigInt(signal - 1)
  const flags = SigchldFlags.NOCLDSTOP | SigchldFlags.NOCLDWAIT
  const source = f.state.signals.signalState
  memoryPublisher({ ...f.parent, generation: FIRST_IMAGE_GENERATION })!(32)
  setSignalDisposition(source, signal, SignalDisposition.HANDLE)
  changeSignalMask(source, SignalMaskHow.BLOCK, mask)
  controlStore(f.state.sigchldFlags, 0, flags)
  requestSignal(f.state.signals, signal)
  const published = f.publish()
  const state = directoryState(published)
  expect(signalMask(state.signals.signalState)).toBe(mask)
  expect(signalDisposition(state.signals.signalState, signal)).toBe(SignalDisposition.HANDLE)
  expect(blockedPendingSignals(source)).toBe(mask)
  expect(blockedPendingSignals(state.signals.signalState)).toBe(0n)
  expect(controlLoad(state.sigchldFlags)).toBe(flags)
  expect(Atomics.load(state.sigchldInfo, 0)).toBe(NO_SIGCHLD_INFO)
  const row = directoryRow(published.directory, published.slot)
  expect(readMemoryPages(Atomics.load(row, PROCESS_MEMORY_PAGES), published.pid)).toBe(0)
  expect(controlLoad(state.membership, 0)).toBe(controlLoad(f.state.membership, 0))
  expect(controlLoad(state.membership, 1)).toBe(controlLoad(f.state.membership, 1))
  expect(releaseDirectoryStampUnit(published.stamp)).toBe(true)
})
