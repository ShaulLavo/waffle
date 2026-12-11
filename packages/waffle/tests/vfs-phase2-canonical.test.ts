import { closeProcess } from "./fixtures/dispatcher-probes.js"
import { mountDefaultEphemeral } from "./fixtures/ephemeral-mounts.js"
import { describe, expect, test } from "bun:test"
import { DevfsDriver } from "../vfs/devfs.js"
import { VfsEngine } from "../vfs/engine.js"
import { Errno, VfsErrnoError, type ErrnoCode } from "../vfs/errno.js"
import { FD_FLAG_CLOEXEC } from "../vfs/fcntl-fd-flags.js"
import {
  FD_RIGHT_READ,
  FD_RIGHT_STAT,
  FD_RIGHT_WRITE,
  FsContextTable,
  PollEvent,
  STATUS_FLAG_APPEND,
  STATUS_FLAG_NONBLOCK,
  STATUS_FLAG_SYNC,
  pollDescriptors,
} from "../vfs/kernel/index.js"
import { ProcfsDriver } from "../vfs/procfs.js"
import { ForkExitMode } from "../vfs/kernel/fork-exit-mode.js"
import { ProcfsSource } from "../vfs/kernel/procfs-source.js"
import {
  FcntlFdCmd,
  LaneSupervisor,
  VfsGuestClient,
  VfsKernelDispatcher,
} from "../vfs/transport/index.js"
import type { CallerContext } from "../vfs/types.js"
import { WASI_GRANT_ALL, wasiBaseWithin } from "../vfs/kernel/grant.js"
import { workerClock } from "../vfs/kernel/kernel-clock.js"
import { kernelProcfsSystem } from "../vfs/worker/kernel-procfs-system.js"

/** `/proc`'s machine-wide files, as the kernel Worker serves them. */
const PROCFS_OPTIONS = { system: kernelProcfsSystem(workerClock) }

const enc = new TextEncoder()
const dec = new TextDecoder()

async function expectErrno(promise: Promise<unknown>, errno: ErrnoCode): Promise<void> {
  try {
    await promise
    throw new Error(`Expected VfsErrnoError(${errno}), but resolved`)
  } catch (err) {
    expect(err).toBeInstanceOf(VfsErrnoError)
    expect((err as VfsErrnoError).errno).toBe(errno)
  }
}

async function createPhase2Harness() {
  const engine = new VfsEngine()
  const processTable = new FsContextTable(engine)
  const devfs = new DevfsDriver()
  // No process owner maps its rows here, so `/proc` lists no process.
  const procfs = new ProcfsDriver(new ProcfsSource(processTable), PROCFS_OPTIONS)
  await mountDefaultEphemeral(engine, { devfs, procfs })

  const supervisor = new LaneSupervisor({ ownerEpoch: 1 })
  const dispatcher = new VfsKernelDispatcher(engine, supervisor, { processTable })

  const clients: VfsGuestClient[] = []
  // Each lane's context runs for the task with the same number, so locks report it as `l_pid`.
  const spawnLane = (caller: CallerContext): VfsGuestClient => {
    if (!processTable.getProcess(caller.contextKey)) {
      processTable.createProcess({
        context: caller.contextKey,
        task: { taskPid: caller.contextKey },
        caller,
      })
    }
    const lane = supervisor.admitLane()
    const mc = new MessageChannel()
    dispatcher.attachLane(lane.view, mc.port1, { caller })
    const client = new VfsGuestClient({
      laneId: lane.view.laneId,
      sab: lane.view.sab,
      doorbellPort: mc.port2,
      ownerEpoch: supervisor.ownerEpoch,
      caller,
    })
    clients.push(client)
    return client
  }

  const cleanup = async (): Promise<void> => {
    await dispatcher.close()
    for (const c of clients) c.close()
    supervisor.terminateOwner("test cleanup")
  }

  return { engine, processTable, supervisor, dispatcher, spawnLane, cleanup }
}

/** Shared canonical syscall corpus run identically through single-thread and multi-thread routes. */
async function runCanonicalCorpus(
  laneA: VfsGuestClient,
  laneB: VfsGuestClient,
  prefix: string,
): Promise<void> {
  await laneA.mkdir(prefix, 0o755)
  await laneB.chdir(prefix)
  expect(dec.decode(await laneA.getcwd())).toBe(prefix)

  // Relative open on laneA, shared FD write/read/seek/dup2/fstat on laneB!
  const fd1 = await laneA.open("data.bin", {
    access: "readwrite",
    create: true,
    exclusive: true,
    mode: 0o644,
  })
  expect(await laneB.write(fd1, enc.encode("hello world"))).toBe(11)
  expect(await laneA.seek(fd1, 0n, "set")).toBe(0n)

  const buf1 = new Uint8Array(5)
  expect(await laneB.read(fd1, buf1)).toBe(5)
  expect(dec.decode(buf1)).toBe("hello")

  // dup2 onto fd 20 with O_CLOEXEC on laneA, verify shared offset & independent cloexec on laneB!
  const fd20 = await laneA.dup2(fd1, 20, { cloexec: true, isDup3: true })
  expect(fd20).toBe(20)
  expect(await laneB.fcntlFd(fd1, FcntlFdCmd.F_GETFD)).toBe(0n)
  expect(await laneB.fcntlFd(fd20, FcntlFdCmd.F_GETFD)).toBe(BigInt(FD_FLAG_CLOEXEC))

  const buf2 = new Uint8Array(6)
  expect(await laneA.read(fd20, buf2)).toBe(6)
  expect(dec.decode(buf2)).toBe(" world")

  // pwrite/pread preserve shared cursor
  expect(await laneB.write(fd1, enc.encode("W"), 6n)).toBe(1)
  const full = new Uint8Array(11)
  expect(await laneA.read(fd20, full, 0n)).toBe(11)
  expect(dec.decode(full)).toBe("hello World")

  // Regular file poll reports POLLIN | POLLOUT across sibling lanes
  const polled = await laneB.poll([{ fd: fd1, events: PollEvent.POLLIN | PollEvent.POLLOUT }], 500)
  expect(polled.length).toBe(1)
  expect((polled[0]!.revents & PollEvent.POLLIN) !== 0).toBe(true)
  expect((polled[0]!.revents & PollEvent.POLLOUT) !== 0).toBe(true)

  await laneB.closeFd(fd20)
  await laneA.closeFd(fd1)
  await laneA.unlink("data.bin")
  await laneA.chdir("/")
  await laneB.rmdir(prefix)
}

/** Where a fork child's own context goes, clear of every context the tests name. */
const FORK_CONTEXT_OFFSET = 10_000

/**
 * `fork()` then `exec`, as the kernel sees them: `parent` forks a child in fork-child mode, the
 * child stages its exec successor in context `successor` and the exec commits. The successor keeps
 * the child's task, so its pid is `successor`, and it shares the parent's open descriptions
 * except the close-on-exec ones, which the exec drops. It then runs beside the parent.
 */
async function forkExec(table: FsContextTable, parent: number, successor: number): Promise<void> {
  const { incarnation } = table.requireProcess(parent)
  const forkContext = successor + FORK_CONTEXT_OFFSET
  const fork = table.enterForkChild(parent, incarnation, forkContext, successor, 0)
  await table.stageContext({
    parentContextKey: fork.childContextKey,
    childContext: successor,
    sameTask: true,
    dropCloexec: true,
    includeCwd: false,
    port: 0,
  })
  await table.exitForkChild(fork.childContextKey, ForkExitMode.EXEC_COMMIT)
  table.publishProcess(successor)
}

describe("VFS Phase 2 Canonical Semantics Integration (K5-K7)", () => {
  test("K5: single-thread vs multi-thread shared-process route parity", async () => {
    const h = await createPhase2Harness()
    try {
      const caller1: CallerContext = { contextKey: 101, uid: 0, gid: 0, umask: 0o022 }
      const single = h.spawnLane(caller1)
      await runCanonicalCorpus(single, single, "/single-corpus")

      // Multi-thread: two distinct SAB lanes attached to the SAME pid sharing ONE ProcessFdTable!
      const caller2: CallerContext = { contextKey: 102, uid: 0, gid: 0, umask: 0o022 }
      const t1 = h.spawnLane(caller2)
      const t2 = h.spawnLane(caller2)
      await runCanonicalCorpus(t1, t2, "/threaded-corpus")
    } finally {
      await h.cleanup()
    }
  })

  test("K6 & K7: fork OFD sharing vs POSIX/OFD locks, close-any lock release, exec FD_CLOEXEC, monotonic rights, and signal EINTR", async () => {
    const h = await createPhase2Harness()
    try {
      const parentCaller: CallerContext = { contextKey: 200, uid: 0, gid: 0, umask: 0o022 }
      const parent = h.spawnLane(parentCaller)

      const fdKeep = await parent.open("/shared.txt", {
        access: "readwrite",
        create: true,
        exclusive: true,
        mode: 0o644,
      })
      await parent.write(fdKeep, enc.encode("0123456789"))
      await parent.seek(fdKeep, 0n, "set")

      const fdCloexec = await parent.open("/secret.txt", {
        access: "readwrite",
        create: true,
        exclusive: true,
        cloexec: true,
        mode: 0o600,
      })

      // Monotonic rights attenuation: dropping WRITE prevents write and cannot be escalated back!
      const fdRo = await parent.dup(fdKeep)
      const parentFds = h.processTable.requireProcess(parentCaller.contextKey).fds
      const readOnlyBase = wasiBaseWithin(FD_RIGHT_READ | FD_RIGHT_STAT, false)
      const narrowed = parentFds.narrowGrant(fdRo, readOnlyBase, WASI_GRANT_ALL, {
        kernelRights: true,
      })
      expect(narrowed.grant.base).toBe(readOnlyBase)
      const readOnlyRights = parentFds.require(fdRo).rights
      expect(readOnlyRights & FD_RIGHT_WRITE).toBe(0n)
      await expectErrno(parent.write(fdRo, enc.encode("nope")), Errno.EACCES)
      const escalated = parentFds.narrowGrant(fdRo, WASI_GRANT_ALL, WASI_GRANT_ALL, {
        kernelRights: true,
      })
      expect(escalated.grant.base).toBe(readOnlyBase)
      expect(parentFds.require(fdRo).rights).toBe(readOnlyRights)
      await parent.closeFd(fdRo)

      // Parent acquires BOTH a POSIX lock on [0, 5) and an OFD lock on [5, 10)
      await parent.fcntlLock(fdKeep, {
        style: "posix",
        type: "exclusive",
        start: 0n,
        length: 5n,
      })
      await parent.fcntlLock(fdKeep, {
        style: "ofd",
        type: "exclusive",
        start: 5n,
        length: 5n,
      })

      // Fork, then exec in the child: pid 201 shares OFDs with the parent, and the exec dropped
      // the close-on-exec descriptor.
      await forkExec(h.processTable, 200, 201)
      const child = h.spawnLane({ contextKey: 201, uid: 0, gid: 0, umask: 0o022 })
      await expectErrno(child.fstat(fdCloexec), Errno.EBADF)

      // Child shares OFD offset with parent!
      const cbuf = new Uint8Array(4)
      expect(await child.read(fdKeep, cbuf)).toBe(4)
      expect(dec.decode(cbuf)).toBe("0123")
      expect(await parent.seek(fdKeep, 0n, "current")).toBe(4n)

      // Child does NOT inherit parent's POSIX lock -> F_GETLK sees parent pid 200!
      const conflict = await child.fcntlGetLock(fdKeep, {
        style: "posix",
        type: "exclusive",
        start: 0n,
        length: 5n,
      })
      expect(conflict).toBeDefined()
      expect(conflict!.pid).toBe(200)

      // Child parks on F_SETLKW; signal delivery wakes it with EINTR!
      const parkedSig = child.fcntlLock(fdKeep, {
        style: "posix",
        type: "exclusive",
        start: 0n,
        length: 5n,
        wait: true,
      })
      await new Promise((r) => setTimeout(r, 15))
      h.processTable.deliverSignal(201, 2)
      await expectErrno(parkedSig, Errno.EINTR)

      // Child parks again on F_SETLKW; parent exit releases parent's POSIX lock immediately
      // (even though child keeps shared OFD open!) and child acquires it!
      const parkedExit = child.fcntlLock(fdKeep, {
        style: "posix",
        type: "exclusive",
        start: 0n,
        length: 5n,
        wait: true,
      })
      await new Promise((r) => setTimeout(r, 15))
      await closeProcess(h.dispatcher, 200)
      await parkedExit

      // Meanwhile, an unrelated process 202 STILL sees the OFD lock on [5, 10) held by the shared OFD!
      const outsider = h.spawnLane({ contextKey: 202, uid: 0, gid: 0, umask: 0o022 })
      const outFd = await outsider.open("/shared.txt", { access: "readwrite" })
      const ofdConflict = await outsider.fcntlGetLock(outFd, {
        style: "ofd",
        type: "exclusive",
        start: 5n,
        length: 5n,
      })
      expect(ofdConflict).toBeDefined()
      expect(ofdConflict!.pid).toBe(-1)

      // POSIX close-any rule: child opens a second fd to /shared.txt and closes it -> child's POSIX lock releases!
      const childFd2 = await child.open("/shared.txt", { access: "read" })
      await child.closeFd(childFd2)
      expect(
        await outsider.fcntlGetLock(outFd, {
          style: "posix",
          type: "exclusive",
          start: 0n,
          length: 5n,
        }),
      ).toBeUndefined()

      // A second exec, by the exec successor 201: its own close-on-exec descriptor is dropped,
      // and fdKeep survives.
      const childCloexec = await child.open("/secret.txt", { access: "read", cloexec: true })
      const held = h.processTable.requireProcess(201).fds.listEntries()
      expect(held.map((entry) => entry.fd)).toContain(childCloexec)
      const predecessorKey = h.processTable.requireProcess(201).contextKey
      await h.processTable.stageContext({
        parentContext: 201,
        childContext: 203,
        sameTask: true,
        dropCloexec: true,
        port: 0,
      })
      const successor = h.spawnLane({ contextKey: 203, uid: 0, gid: 0, umask: 0o022 })
      h.processTable.publishProcess(203)
      await h.processTable.retireContextByKey(predecessorKey)
      await expectErrno(successor.fstat(childCloexec), Errno.EBADF)
      expect((await successor.fstat(fdKeep)).size).toBe(10n)
      const successorFds = h.processTable.requireProcess(203).fds.listEntries()
      const kept = successorFds.map((entry) => entry.fd)
      expect(kept).toContain(fdKeep)
      expect(kept).not.toContain(childCloexec)

      await outsider.closeFd(outFd)
      await successor.closeFd(fdKeep)
    } finally {
      await h.cleanup()
    }
  })

  test("Responsiveness: runnable dispatch stays responsive while a thread is parked on F_SETLKW", async () => {
    const h = await createPhase2Harness()
    try {
      const holder = h.spawnLane({ contextKey: 500, uid: 0, gid: 0, umask: 0o022 })
      const tLock = h.spawnLane({ contextKey: 501, uid: 0, gid: 0, umask: 0o022 })
      const tRunner = h.spawnLane({ contextKey: 501, uid: 0, gid: 0, umask: 0o022 })

      const lockFileHolder = await holder.open("/contended.lock", {
        access: "readwrite",
        create: true,
        exclusive: true,
      })
      await holder.fcntlLock(lockFileHolder, {
        style: "posix",
        type: "exclusive",
        start: 0n,
        length: 0n,
      })
      const lockFileWaiter = await tLock.open("/contended.lock", { access: "readwrite" })

      const parkedLock = tLock.fcntlLock(lockFileWaiter, {
        style: "posix",
        type: "exclusive",
        start: 0n,
        length: 0n,
        wait: true,
      })
      await new Promise((r) => setTimeout(r, 10))

      // While tLock is parked, tRunner (same pid 501!) runs 50 syscalls with zero blocking!
      for (let i = 0; i < 50; i++) {
        const p = `/run/fast-${i}.txt`
        const fd = await tRunner.open(p, {
          access: "readwrite",
          create: true,
          exclusive: true,
        })
        expect(await tRunner.write(fd, enc.encode(`v-${i}`))).toBe(`v-${i}`.length)
        await tRunner.closeFd(fd)
        expect((await tRunner.stat(p)).size).toBe(BigInt(`v-${i}`.length))
        await tRunner.unlink(p)
      }

      await holder.closeFd(lockFileHolder)
      await parkedLock

      await tLock.closeFd(lockFileWaiter)
    } finally {
      await h.cleanup()
    }
  })

  test("K5 & K6 real Worker: dedicated Worker shares pid/cwd/FD table and wakes from Atomics.wait with EINTR", async () => {
    const h = await createPhase2Harness()
    const pid = 600
    const caller: CallerContext = { contextKey: pid, uid: 0, gid: 0, umask: 0o022 }
    const mainLane = h.spawnLane(caller)

    const workerLane = h.supervisor.admitLane()
    const mc = new MessageChannel()
    h.dispatcher.attachLane(workerLane.view, mc.port1, { caller })

    const workerUrl = new URL("./fixtures/vfs-phase2-worker.ts", import.meta.url)
    const worker = new Worker(workerUrl.href, { type: "module" })
    try {
      await mainLane.mkdir("/worker-dir", 0o755)
      await mainLane.chdir("/worker-dir")
      const sharedFd = await mainLane.open("shared.txt", {
        access: "readwrite",
        create: true,
        exclusive: true,
      })
      await mainLane.write(sharedFd, enc.encode("main-wrote-this"))
      const lockHolderFd = await mainLane.open("worker-lock.txt", {
        access: "readwrite",
        create: true,
        exclusive: true,
      })
      const lockWaitFd = await mainLane.open("worker-lock.txt", { access: "readwrite" })
      await mainLane.flock(lockHolderFd, "exclusive")

      let resolveParking!: (msg: Record<string, unknown>) => void
      const parkingReady = new Promise<Record<string, unknown>>((resolve) => {
        resolveParking = resolve
      })
      const workerDone = new Promise<Record<string, unknown>>((resolve, reject) => {
        worker.onmessage = (ev: MessageEvent) => {
          const msg = ev.data as Record<string, unknown>
          if (msg.stage === "parking-on-lock") resolveParking(msg)
          else resolve(msg)
        }
        worker.onerror = (ev) => reject(new Error(ev.message))
      })

      worker.postMessage(
        {
          laneId: workerLane.view.laneId,
          sab: workerLane.view.sab,
          ownerEpoch: workerLane.ownerEpoch,
          context: pid,
          sharedFd,
          lockWaitFd,
        },
        [mc.port2],
      )

      const mid = await parkingReady
      expect(mid.workerCwd).toBe("/worker-dir")
      expect(mid.appendShared).toBe(true)
      expect(mid.fdPollReady).toBe(true)
      expect(mid.sharedText).toBe("main-wrote-this")
      expect((await mainLane.stat("/worker-dir/sibling.txt")).size).toBe(11n)

      // Wait briefly for the Worker to enter Atomics.wait on lockWaitFd, then deliver SIGINT!
      await new Promise((r) => setTimeout(r, 25))
      h.processTable.deliverSignal(pid, 2)

      const done = await workerDone
      expect(done.eintrCaught).toBe(true)
      expect(done.caughtErrno).toBe(Errno.EINTR)
      expect(done.postStatSize).toBe(11)

      await mainLane.closeFd(sharedFd)
      await mainLane.closeFd(lockWaitFd)
      await mainLane.closeFd(lockHolderFd)
    } finally {
      worker.terminate()
      await h.cleanup()
    }
  })

  test("Adversarial K5-K7 edge cases: symlink chdir/dotdot and idle signal", async () => {
    const h = await createPhase2Harness()
    try {
      const proc = h.spawnLane({ contextKey: 700, uid: 0, gid: 0, umask: 0o022 })

      // 1. Signal delivered while lane is IDLE must NOT poison the next syscall!
      h.processTable.deliverSignal(700, 28) // SIGWINCH on idle lane
      expect(dec.decode(await proc.getcwd())).toBe("/")

      // 2. Symlink chdir resolves canonical real path, and relative symlink/../sibling follows symlink BEFORE '..'!
      await proc.mkdir("/real-a", 0o755)
      await proc.mkdir("/real-a/deep", 0o755)
      const sfd = await proc.open("/real-a/target.txt", {
        access: "readwrite",
        create: true,
        exclusive: true,
      })
      await proc.write(sfd, enc.encode("deep-sibling"))
      await proc.closeFd(sfd)
      await proc.symlink("/real-a/deep", "/link-deep")
      expect((await proc.stat("link-deep/../target.txt")).size).toBe(12n)
      await proc.chdir("/link-deep")
      expect(dec.decode(await proc.getcwd())).toBe("/real-a/deep")
      await proc.chdir("/")
    } finally {
      await h.cleanup()
    }
  })

  test("shared OFD across fork, FD-slot lock cancel & non-stale POSIX release, and exitProcess lane retirement", async () => {
    const h = await createPhase2Harness()
    try {
      const p1 = h.spawnLane({ contextKey: 810, uid: 0, gid: 0, umask: 0o022 })
      const fd = await p1.open("/shared-ofd.txt", {
        access: "readwrite",
        create: true,
        exclusive: true,
      })
      await p1.write(fd, enc.encode("hi"))

      // Fork shares ONE CanonicalOfd: F_SETFL O_NONBLOCK and O_APPEND propagate across fork!
      await forkExec(h.processTable, 810, 811)
      const child = h.spawnLane({ contextKey: 811, uid: 0, gid: 0, umask: 0o022 })
      await p1.fcntlFd(fd, FcntlFdCmd.F_SETFL, BigInt(STATUS_FLAG_NONBLOCK | STATUS_FLAG_APPEND))
      const childFl = Number(await child.fcntlFd(fd, FcntlFdCmd.F_GETFL))
      expect((childFl & STATUS_FLAG_NONBLOCK) !== 0).toBe(true)
      expect((childFl & STATUS_FLAG_APPEND) !== 0).toBe(true)

      await forkExec(h.processTable, 810, 812)
      const exitChild = h.spawnLane({ contextKey: 812, uid: 0, gid: 0, umask: 0o022 })

      // Closing waiting FD cancels parked F_SETLKW with EBADF immediately, AND later dropping
      // child's shared copy MUST NOT release a fresh POSIX lock acquired by parent after closing!
      const p1b = h.spawnLane({ contextKey: 810, uid: 0, gid: 0, umask: 0o022 })
      await child.fcntlLock(fd, { style: "posix", type: "exclusive", start: 0n, length: 4n })
      const parked = p1.fcntlLock(fd, {
        style: "posix",
        type: "exclusive",
        start: 0n,
        length: 4n,
        wait: true,
      })
      await new Promise((r) => setTimeout(r, 15))
      await p1b.closeFd(fd)
      await expectErrno(parked, Errno.EBADF)

      // Child releases its lock; parent reopens /shared-ofd.txt and takes a new POSIX lock;
      // then child closes its inherited FD -> parent's new POSIX lock MUST remain held!
      await child.fcntlLock(fd, { style: "posix", type: "unlock", start: 0n, length: 4n })
      const p1NewFd = await p1.open("/shared-ofd.txt", { access: "readwrite" })
      await p1.fcntlLock(p1NewFd, { style: "posix", type: "exclusive", start: 0n, length: 4n })
      await child.closeFd(fd)
      const observer = h.spawnLane({ contextKey: 813, uid: 0, gid: 0, umask: 0o022 })
      const obsFd = await observer.open("/shared-ofd.txt", { access: "readwrite" })
      const conflict = await observer.fcntlGetLock(obsFd, {
        style: "posix",
        type: "exclusive",
        start: 0n,
        length: 4n,
      })
      expect(conflict?.pid).toBe(810)
      await observer.closeFd(obsFd)
      await p1.closeFd(p1NewFd)

      // Direct exitProcess() retires attached lanes cleanly (caller wakes with OWNER_LOST, never hangs!)
      await h.processTable.exitProcess(812)
      await expect(exitChild.getcwd()).rejects.toThrow()
    } finally {
      await h.cleanup()
    }
  })

  test("inode-bound cwd survives rename, ignores recreated old path, and unlinked cwd fails ENOENT", async () => {
    const h = await createPhase2Harness()
    try {
      const proc = h.spawnLane({ contextKey: 820, uid: 0, gid: 0, umask: 0o022 })
      await proc.mkdir("/cwd-old", 0o755)
      await proc.chdir("/cwd-old")
      const f = await proc.open("inside.txt", {
        access: "readwrite",
        create: true,
        exclusive: true,
      })
      await proc.write(f, enc.encode("original-dir"))
      await proc.closeFd(f)

      // Rename cwd AND recreate a fake directory at the old path!
      await proc.rename("/cwd-old", "/cwd-new")
      await proc.mkdir("/cwd-old", 0o755)
      expect(dec.decode(await proc.getcwd())).toBe("/cwd-new")
      expect(dec.decode((await proc.readFile("inside.txt", 1024)).bytes)).toBe("original-dir")

      // Unlink cwd -> getcwd() MUST throw ENOENT (never return a partial path!)
      await proc.unlink("inside.txt")
      await proc.rmdir("/cwd-new")
      await expectErrno(proc.getcwd(), Errno.ENOENT)
      await proc.chdir("/")
      expect(dec.decode(await proc.getcwd())).toBe("/")
    } finally {
      await h.cleanup()
    }
  })

  test("poll error cleanup", async () => {
    const h = await createPhase2Harness()
    try {
      // pollDescriptors cleans up subscriptions if readiness() throws!
      let unsubscribed = false
      await expect(
        pollDescriptors([
          {
            fd: 1,
            events: PollEvent.POLLIN,
            readiness: () => {
              throw new VfsErrnoError(Errno.EIO, "boom")
            },
            subscribe: () => () => {
              unsubscribed = true
            },
          },
        ]),
      ).rejects.toThrow("boom")
      expect(unsubscribed).toBe(false) // threw on immediate scan before subscribing!
      let calls = 0
      await expect(
        pollDescriptors([
          {
            fd: 1,
            events: PollEvent.POLLIN,
            readiness: () => {
              calls++
              if (calls === 2) throw new VfsErrnoError(Errno.EIO, "post-reg boom")
              return 0
            },
            subscribe: () => () => {
              unsubscribed = true
            },
          },
        ]),
      ).rejects.toThrow("post-reg boom")
      expect(unsubscribed).toBe(true)
    } finally {
      await h.cleanup()
    }
  })

  test("exit PID lock reuse, poll sub cleanup, and O_SYNC F_GETFL", async () => {
    const h = await createPhase2Harness()
    try {
      const rootCaller: CallerContext = { contextKey: 900, uid: 0, gid: 0, umask: 0o022 }
      const p1 = h.spawnLane(rootCaller)
      const syncFd = await p1.open("/r3-lock", {
        access: "readwrite",
        create: true,
        exclusive: true,
        sync: true,
      })
      // F_GETFL reports O_SYNC!
      const fl = Number(await p1.fcntlFd(syncFd, FcntlFdCmd.F_GETFL))
      expect((fl & STATUS_FLAG_SYNC) !== 0).toBe(true)
      await p1.fcntlLock(syncFd, { style: "posix", type: "exclusive", start: 0n, length: 10n })

      // Exiting pid 900 releases PID locks synchronously BEFORE PID reuse!
      const exitPromise = h.processTable.exitProcess(900)
      h.processTable.createProcess({
        context: 900,
        task: { taskPid: 900 },
        caller: rootCaller,
      })
      const p1Reused = h.spawnLane(rootCaller)
      const reusedFd = await p1Reused.open("/r3-lock", { access: "readwrite" })
      await p1Reused.fcntlLock(reusedFd, {
        style: "posix",
        type: "exclusive",
        start: 0n,
        length: 10n,
      })
      await exitPromise
      // Replacement process's POSIX lock MUST still be held after old exitPromise finishes!
      const pOther = h.spawnLane({ contextKey: 901, uid: 0, gid: 0, umask: 0o022 })
      const otherFd = await pOther.open("/r3-lock", { access: "readwrite" })
      const conflict = await pOther.fcntlGetLock(otherFd, {
        style: "posix",
        type: "exclusive",
        start: 0n,
        length: 10n,
      })
      expect(conflict?.pid).toBe(900)

      // Throwing subscribe() AND sync-notifying subscribe() clean up every subscription!
      let firstCleaned = false
      await expect(
        pollDescriptors([
          {
            fd: 1,
            events: PollEvent.POLLIN,
            readiness: () => 0,
            subscribe: () => () => {
              firstCleaned = true
            },
          },
          {
            fd: 2,
            events: PollEvent.POLLIN,
            readiness: () => 0,
            subscribe: () => {
              throw new VfsErrnoError(Errno.EIO, "sub fail")
            },
          },
        ]),
      ).rejects.toThrow("sub fail")
      expect(firstCleaned).toBe(true)

      let syncSubCleaned = false
      let readyNow = false
      const syncPoll = await pollDescriptors([
        {
          fd: 3,
          events: PollEvent.POLLIN,
          readiness: () => (readyNow ? PollEvent.POLLIN : 0),
          subscribe: (notify) => {
            readyNow = true
            notify()
            return () => {
              syncSubCleaned = true
            }
          },
        },
      ])
      expect(syncPoll.length).toBe(1)
      expect(syncSubCleaned).toBe(true)

      // Sync abort triggered inside subscribe() settles EINTR and cleans up subscriptions!
      const ac = new AbortController()
      let abortSubCleaned = false
      await expectErrno(
        pollDescriptors(
          [
            {
              fd: 4,
              events: PollEvent.POLLIN,
              readiness: () => 0,
              subscribe: () => {
                ac.abort()
                return () => {
                  abortSubCleaned = true
                }
              },
            },
          ],
          { signal: ac.signal },
        ),
        Errno.EINTR,
      )
      expect(abortSubCleaned).toBe(true)
    } finally {
      await h.cleanup()
    }
  })
})
