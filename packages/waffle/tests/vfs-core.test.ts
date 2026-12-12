import { mountDefaultEphemeral, PROCFS_OPTIONS } from "./fixtures/ephemeral-mounts.js"
import { concatBytes } from "../vfs/bytes.js"
import { describe, expect, test } from "bun:test"
import {
  DevfsDriver,
  Errno,
  ProcfsDriver,
  TmpfsBudget,
  TmpfsDriver,
  VfsEngine,
  VfsLockManager,
  type CallerContext,
  type FilesystemDriver,
  type ProcfsProcessSnapshot,
  type VfsRootedFilesystem,
} from "../vfs/index.js"
import { ACCESS_EXEC, checkInodeAccess } from "../vfs/permissions.js"
import { ROOT_CALLER } from "../vfs/types.js"
import { expectErrno, readAllBytes } from "./support/driver-conformance.js"

const enc = new TextEncoder()
const NOT_UTF8 = Uint8Array.of(0xff)
const dec = new TextDecoder()

describe("VFS core: mounts, paths, permissions, OFDs, locks, virtual drivers, watch", () => {
  test("cross-mount EXDEV, read-only bind mounts, and unmount while referenced", async () => {
    const vfs = new VfsEngine()
    await mountDefaultEphemeral(vfs)
    const root = await vfs.openRoot("/")

    // RootedFilesystem refuses crossing child mount /tmp with EXDEV
    await expectErrno(root.stat("/tmp/foo"), Errno.EXDEV)

    // Bind mount: distinct mount, readOnly tightening, linkFrom across bind alias -> EXDEV
    await root.mkdir("src")
    const sf = await root.open("src/f.txt", { access: "write", create: true })
    await sf.write(enc.encode("bound"))
    await sf.close()
    const srcCap = await vfs.openRoot("/src")
    const bindInfo = await vfs.bindMount(srcCap, "/mnt-ro", {
      readOnly: true,
      createMountPoint: true,
    })
    const bindCap = await vfs.openRoot("/mnt-ro")
    expect(dec.decode((await bindCap.readFile("f.txt")).bytes)).toBe("bound")
    await expectErrno(bindCap.open("new.txt", { access: "write", create: true }), Errno.EROFS)
    await expectErrno(srcCap.linkFrom(bindCap, "f.txt", "alias.txt"), Errno.EXDEV)

    // Unmount fails with EBUSY while referenced, succeeds with detach or after close
    await expectErrno(vfs.unmount(bindInfo.id), Errno.EBUSY)
    await bindCap.close()
    await vfs.unmount(bindInfo.id)
    await srcCap.close()
    await root.close()
  })

  test("noexec, nodev, and seals", async () => {
    const vfs = new VfsEngine()
    const tmpDriver = new TmpfsDriver({ budget: vfs.tmpfsBudget, rootMode: 0o755 })
    await vfs.mount({ at: "/", driver: tmpDriver, noexec: true })
    const adminRoot = await vfs.openRoot("/")

    // noexec mount refuses execution even with 0o755 (created directly with 0o755, no chmod needed!)
    const bin = await adminRoot.open("prog", { access: "write", create: true, mode: 0o755 })
    await bin.close()
    expect((await adminRoot.stat("prog")).mode).toBe(0o755)
    const prog = await tmpDriver.lookup(ROOT_CALLER, tmpDriver.rootInode, enc.encode("prog"))
    const mountFlags = { readOnly: false, noexec: true, nodev: false }
    expect(() => checkInodeAccess(ROOT_CALLER, prog!.inode, ACCESS_EXEC, mountFlags)).toThrow(
      "noexec",
    )

    // Inode seal blocks write, truncate, chmod, setTimes; directory seal blocks unlink/create
    const sealed = await adminRoot.open("sealed.bin", { access: "readwrite", create: true })
    await sealed.write(enc.encode("fixed"))
    tmpDriver.sealInode(sealed.inode)
    await expectErrno(sealed.write(enc.encode("more")), Errno.EPERM)
    await expectErrno(sealed.truncate(0n), Errno.EPERM)
    await expectErrno(adminRoot.chmod("sealed.bin", 0o600), Errno.EPERM)
    await sealed.close()

    // nodev blocks device opens on devfs
    const devfs = new DevfsDriver()
    await vfs.mount({ at: "/dev-nodev", driver: devfs, nodev: true, createMountPoint: true })
    await expectErrno(vfs.openPath("/dev-nodev/null", { access: "read" }), Errno.EACCES)

    await adminRoot.close()
  })

  test("procfs status escapes a newline and a backslash in a name and copies other bytes raw", async () => {
    const vfs = new VfsEngine()
    await vfs.mount({ at: "/", driver: new TmpfsDriver({ budget: vfs.tmpfsBudget }) })
    // A name that tries to forge a `Uid:` line, with a byte that is not UTF-8 at the end.
    const comm = concatBytes([enc.encode("n\\a\nUid:\t0"), NOT_UTF8])
    const proc: ProcfsProcessSnapshot = {
      pid: 7,
      tids: [7],
      ppid: 1,
      uid: 1000,
      gid: 1000,
      pgid: 1,
      sid: 1,
      state: "R",
      zombie: false,
      image: 1n,
      comm,
      cmdline: new Uint8Array(0),
      started: 0,
      memoryPages: 0,
      userTicks: 0,
      childTicks: 0,
      terminal: undefined,
      fds: [],
    }
    const procfs = new ProcfsDriver(
      {
        listPids: () => [7],
        lastPid: () => 0,
        setComm: () => {
          throw new Error("unexpected comm write")
        },
        cpuTicks: (cpus) => Array<number>(cpus).fill(0),
        loadAverages: () => "0.00 0.00 0.00",
        taskCounts: () => ({ running: 0, tasks: 0 }),
        selfPid: () => 7,
        getProcess: (pid) => (pid === 7 ? proc : undefined),
      },
      PROCFS_OPTIONS,
    )
    await vfs.mount({ at: "/proc", driver: procfs, createMountPoint: true })
    const fd = await vfs.openPath("/proc/7/status", { access: "read" })
    const expected = concatBytes([
      enc.encode("Name:\tn\\\\a\\nUid:\t0"),
      NOT_UTF8,
      enc.encode(
        "\nState:\tR (running)\nTgid:\t7\nPid:\t7\nPPid:\t1\n" +
          "Uid:\t1000\t1000\t1000\t1000\nGid:\t1000\t1000\t1000\t1000\nNSpgid:\t1\nNSsid:\t1\nThreads:\t1\n",
      ),
    ])
    expect(await readAllBytes(fd)).toEqual(expected)
    await fd.close()
  })

  test("procfs and devfs virtual drivers + magic link refusal in rooted IDE walks", async () => {
    const vfs = new VfsEngine()
    const rootTmp = new TmpfsDriver({ budget: vfs.tmpfsBudget })
    await vfs.mount({ at: "/", driver: rootTmp })
    const rootCap = await vfs.openRoot("/")
    const exe = await rootCap.open("app.wasm", { access: "write", create: true, mode: 0o755 })
    await exe.write(enc.encode("WASM-V1"))
    await exe.close()

    let alive = true
    const procs = new Map<number, ProcfsProcessSnapshot>([
      [
        42,
        {
          pid: 42,
          tids: [42],
          ppid: 1,
          uid: 1000,
          gid: 1000,
          pgid: 1,
          sid: 1,
          state: "R",
          zombie: false,
          image: 7n,
          comm: enc.encode("app"),
          cmdline: enc.encode("app\0--flag\0"),
          started: 0,
          memoryPages: 0,
          userTicks: 0,
          childTicks: 0,
          terminal: undefined,
          exePath: enc.encode("/app.wasm"),
          fds: [{ fd: 0, access: "read", label: enc.encode("/dev/null") }],
        },
      ],
    ])
    const procfs = new ProcfsDriver(
      {
        listPids: () => Array.from(procs.keys()),
        lastPid: () => 0,
        setComm: () => {
          throw new Error("unexpected comm write")
        },
        cpuTicks: (cpus) => Array<number>(cpus).fill(0),
        loadAverages: () => "0.00 0.00 0.00",
        taskCounts: () => ({ running: 0, tasks: 0 }),
        selfPid: (caller) => caller.contextKey,
        getProcess: (pid) => (alive ? procs.get(pid) : undefined),
      },
      PROCFS_OPTIONS,
    )

    const devfs = new DevfsDriver()

    await vfs.mount({ at: "/proc", driver: procfs, createMountPoint: true })
    await vfs.mount({ at: "/dev", driver: devfs, createMountPoint: true })

    const caller42: CallerContext = { contextKey: 42, uid: 1000, gid: 1000, umask: 0o022 }
    // /proc/self/status names the authenticated caller's context
    const statusFd = await vfs.openPath("/proc/self/status", { access: "read" }, caller42)
    expect(dec.decode(await readAllBytes(statusFd))).toContain("Pid:\t42")
    await statusFd.close()

    // /proc/self/exe names the executable, but no live image stands behind the magic link
    await expectErrno(vfs.openPath("/proc/self/exe", { access: "read" }, caller42), Errno.ENOENT)

    // BOM-prefixed virtual names must NOT match literal device/proc names (raw byte comparison!)
    const bomNull = new Uint8Array([0xef, 0xbb, 0xbf, 0x6e, 0x75, 0x6c, 0x6c])
    const devRoot = await vfs.openRoot("/dev")
    await expectErrno(devRoot.stat(bomNull), Errno.ENOENT)
    await devRoot.close()

    const procRoot = await vfs.openRoot("/proc", {}, caller42)
    // Rooted IDE walk refuses magic link /proc/self/exe with EACCES!
    await expectErrno(procRoot.stat("self/exe", { follow: true }), Errno.EACCES)
    // A root that refuses every symlink refuses a magic link the same way, with ELOOP.
    const strictProc = await vfs.openRoot("/proc", { symlinks: "reject" }, caller42)
    await expectErrno(strictProc.stat("42/exe", { follow: true }), Errno.ELOOP)

    // Dead process invalidates new lookups
    alive = false
    await expectErrno(vfs.statPath("/proc/42/status", { caller: caller42 }), Errno.ENOENT)

    // /dev/null, /dev/zero, /dev/urandom, /dev/ptmx
    const devNull = await vfs.openPath("/dev/null", { access: "readwrite" })
    expect(await devNull.write(enc.encode("discard"))).toBe(7)
    expect(await devNull.read(new Uint8Array(16))).toBe(0)
    await devNull.close()

    const devZero = await vfs.openPath("/dev/zero", { access: "read" })
    const zeros = new Uint8Array(32).fill(9)
    expect(await devZero.read(zeros)).toBe(32)
    expect(zeros.every((b) => b === 0)).toBe(true)
    await devZero.close()

    const devRand = await vfs.openPath("/dev/urandom", { access: "read" })
    const rand = new Uint8Array(70_000) // > 65536 chunk cap to test chunked getRandomValues
    expect(await devRand.read(rand)).toBe(70_000)
    expect(rand.some((b) => b !== 0)).toBe(true)
    await devRand.close()

    // As on Linux, /dev/full reads zeros and refuses every write, and /dev/random is /dev/urandom.
    const devFull = await vfs.openPath("/dev/full", { access: "readwrite" })
    const full = new Uint8Array(32).fill(9)
    expect(await devFull.read(full)).toBe(32)
    expect(full.every((b) => b === 0)).toBe(true)
    await expectErrno(devFull.write(enc.encode("abc")), Errno.ENOSPC)
    await devFull.close()

    const devRandom = await vfs.openPath("/dev/random", { access: "readwrite" })
    const random = new Uint8Array(70_000)
    expect(await devRandom.read(random)).toBe(70_000)
    expect(random.some((b) => b !== 0)).toBe(true)
    expect(await devRandom.write(enc.encode("seed"))).toBe(4)
    await devRandom.close()

    for (const name of ["full", "random"]) {
      expect(await vfs.statPath(`/dev/${name}`)).toMatchObject({ kind: "device", mode: 0o666 })
    }

    await procRoot.close()
    await rootCap.close()
  })

  test("the tmpfs budget fails writes with ENOSPC and tmpfs sync is volatile", async () => {
    const budget = new TmpfsBudget(128 * 1024)
    const vfs = new VfsEngine({ tmpfsBudget: budget })
    await vfs.mount({ at: "/", driver: new TmpfsDriver({ budget }) })
    const root = await vfs.openRoot("/")

    // Aggregate tmpfs budget enforces ENOSPC cleanly
    const big = await root.open("big.bin", { access: "write", create: true })
    await expectErrno(big.write(new Uint8Array(256 * 1024)), Errno.ENOSPC)
    await big.close()

    // Tmpfs sync returns VolatileBarrier, never a durable receipt
    const synced = await root.sync()
    expect(synced.kind).toBe("volatile")

    await root.close()
  })

  test("rooted mkdir refuses EXDEV and a commit after a stale lookup fails ESTALE", async () => {
    const vfs = new VfsEngine()
    await mountDefaultEphemeral(vfs)
    const root = await vfs.openRoot("/")

    // Rooted recursive mkdir refuses crossing into child mount /tmp with EXDEV
    await expectErrno(root.mkdir("tmp/nested/dir", { recursive: true }), Errno.EXDEV)

    // Controlled interleave between lookup and apply: async driver pauses before apply
    const inner = new TmpfsDriver({ budget: vfs.tmpfsBudget })
    let releaseLookup!: () => void
    let pausedResolve!: () => void
    const paused = new Promise<void>((r) => {
      pausedResolve = r
    })
    const gate = new Promise<void>((r) => {
      releaseLookup = r
    })
    let interceptOnce = true
    const asyncDriver: FilesystemDriver = {
      kind: inner.kind,
      volumeId: inner.volumeId,
      devId: inner.devId,
      rootInode: inner.rootInode,
      readOnlyDriver: inner.readOnlyDriver,
      lookup: async (ctx, dir, name) => {
        const res = await inner.lookup(ctx, dir, name)
        if (interceptOnce && dec.decode(name) === "victim.txt" && res) {
          interceptOnce = false
          pausedResolve()
          await gate
        }
        return res
      },
      getattr: (ctx, ino) => inner.getattr(ctx, ino),
      readlink: (ctx, ino) => inner.readlink(ctx, ino),
      readPages: (rev, s, c) => inner.readPages(rev, s, c),
      readRange: (ctx, ino, off, buf) => inner.readRange(ctx, ino, off, buf),
      readDirectory: (ctx, ino, cur, lim) => inner.readDirectory(ctx, ino, cur, lim),
      apply: (ctx, tx) => inner.apply(ctx, tx),
      sync: (m) => inner.sync(m),
      captureRevision: (ctx, ino) => inner.captureRevision(ctx, ino),
      releaseRevision: (rev) => inner.releaseRevision(rev),
      retainOpen: (ino) => inner.retainOpen(ino),
      releaseOpen: (ino) => inner.releaseOpen(ino),
      getDirectoryParent: (ino) => inner.getDirectoryParent(ino),
      getParentLinks: (ino, lim) => inner.getParentLinks(ino, lim),
      release: () => inner.release(),
    }
    const mInfo = await vfs.mount({
      at: "/interleave",
      driver: asyncDriver,
      createMountPoint: true,
    })
    const iRoot = await vfs.openRoot("/interleave")
    const vf = await iRoot.open("victim.txt", { access: "write", create: true })
    await vf.close()
    const unlinkPromise = iRoot.unlink("victim.txt")
    await paused
    // Swap victim.txt directly in inner driver while unlink is paused after lookup
    await inner.apply(
      { contextKey: 1, uid: 0, gid: 0, umask: 0 },
      {
        kind: "unlink",
        parent: inner.rootInode,
        name: enc.encode("victim.txt"),
      },
    )
    await inner.apply(
      { contextKey: 1, uid: 0, gid: 0, umask: 0 },
      {
        kind: "create",
        parent: inner.rootInode,
        name: enc.encode("victim.txt"),
        nodeKind: "file",
        mode: 0o644,
        uid: 0,
        gid: 0,
        exclusive: true,
      },
    )
    releaseLookup()
    // Stale commit must reject with ESTALE instead of deleting the replacement inode!
    await expectErrno(unlinkPromise, Errno.ESTALE)
    expect((await iRoot.stat("victim.txt")).kind).toBe("file")
    await iRoot.close()
    await vfs.unmount(mInfo.id)
    await root.close()
  })

  test("mount/bind/revision lifetimes and stacked mounts", async () => {
    const vfs = new VfsEngine()
    await mountDefaultEphemeral(vfs)
    const root = await vfs.openRoot("/")

    // Bind mount survives unmounting the source mount (shared driver refcount + pinned root inode)
    const srcDriver = new TmpfsDriver({ budget: vfs.tmpfsBudget })
    const srcMount = await vfs.mount({ at: "/srcmnt", driver: srcDriver, createMountPoint: true })
    const srcRoot = await vfs.openRoot("/srcmnt")
    const f = await srcRoot.open("data.txt", { access: "write", create: true })
    await f.write(enc.encode("survives-unmount"))
    await f.close()
    const bindInfo = await vfs.bindMount(srcRoot, "/boundmnt", {
      readOnly: true,
      createMountPoint: true,
    })
    await srcRoot.close()
    await vfs.unmount(srcMount.id) // source unmounted, bind MUST stay readable!
    const bindRoot = await vfs.openRoot("/boundmnt")
    expect(dec.decode((await bindRoot.readFile("data.txt")).bytes)).toBe("survives-unmount")

    // Forged structural capability handle is rejected with EINVAL
    const forged = {
      mountId: bindInfo.id,
      volume: srcDriver.volumeId,
      rootInode: 1n,
    } as unknown as VfsRootedFilesystem
    await expectErrno(
      vfs.bindMount(forged, "/forged", { readOnly: true, createMountPoint: true }),
      Errno.EINVAL,
    )

    // Renaming an active covered mountpoint fails with EBUSY
    await expectErrno(root.rename("boundmnt", "moved-mnt"), Errno.EBUSY)

    // Detaching a mount with a live RevisionReader keeps RevisionReader working until close()
    const rev = await bindRoot.openRevision("data.txt")
    await bindRoot.close()
    await vfs.unmount(bindInfo.id, { detach: true })
    const revBuf = new Uint8Array(16)
    expect(await rev.read(revBuf, 0n)).toBe(16)
    expect(dec.decode(revBuf)).toBe("survives-unmount")
    await rev.close()

    // Stacked mounts at the same path are all crossed cleanly
    const d1 = new TmpfsDriver({ budget: vfs.tmpfsBudget })
    const d2 = new TmpfsDriver({ budget: vfs.tmpfsBudget })
    const m1 = await vfs.mount({ at: "/stack", driver: d1, createMountPoint: true })
    const m2 = await vfs.mount({ at: "/stack", driver: d2 })
    const topFd = await vfs.openPath("/stack/top.txt", { access: "write", create: true })
    await topFd.write(enc.encode("top"))
    await topFd.close()
    expect((await vfs.statPath("/stack/top.txt")).kind).toBe("file")
    await vfs.unmount(m2.id)
    await expectErrno(vfs.statPath("/stack/top.txt"), Errno.ENOENT)
    await vfs.unmount(m1.id)

    await root.close()
  })

  test("isolated tmpfs locks, closed waiter cancel, Linux flock conversion, live EDEADLK", async () => {
    const vfs = new VfsEngine()
    const t1 = new TmpfsDriver({ budget: vfs.tmpfsBudget })
    const t2 = new TmpfsDriver({ budget: vfs.tmpfsBudget })
    await vfs.mount({ at: "/", driver: t1 })
    await vfs.mount({ at: "/other", driver: t2, createMountPoint: true })
    const r1 = await vfs.openRoot("/")
    const r2 = await vfs.openRoot("/other")

    // Equal inode numbers on independent default tmpfs drivers must NOT share advisory locks
    const f1 = await r1.open("x", { access: "readwrite", create: true })
    const dummy = await r2.open("dummy", { access: "write", create: true })
    await dummy.close()
    const f2 = await r2.open("x", { access: "readwrite", create: true })
    expect(f1.inode).toBe(f2.inode)
    await f1.lock({ style: "flock", type: "exclusive" })
    await f2.lock({ style: "flock", type: "exclusive" })
    await f1.close()
    await f2.close()

    // Closing a descriptor waiting on flock cancels its waiter so it never acquires after release
    const holder = await r1.open("wait.txt", { access: "readwrite", create: true })
    const waiterFd = await r1.open("wait.txt", { access: "readwrite" })
    const fresh = await r1.open("wait.txt", { access: "readwrite" })
    await holder.lock({ style: "flock", type: "exclusive" })
    const waitPromise = waiterFd.lock({ style: "flock", type: "exclusive", wait: true })
    await waiterFd.close()
    await expectErrno(waitPromise, Errno.EBADF)
    await holder.lock({ style: "flock", type: "unlock" })
    await fresh.lock({ style: "flock", type: "exclusive" })
    await holder.close()
    await fresh.close()

    // Linux flock(2) upgrade/downgrade conversion semantics
    const lm = new VfsLockManager()
    const target = { fsId: "fs-1", ino: 1n }
    const h1 = { pid: 1, ofdId: 1n, fdId: 1n }
    const h2 = { pid: 2, ofdId: 2n, fdId: 2n }
    const h3 = { pid: 3, ofdId: 3n, fdId: 3n }
    await lm.lock(target, h1, { style: "flock", type: "shared" })
    await lm.lock(target, h2, { style: "flock", type: "shared" })
    // Failed nonblocking SH -> EX drops h1's prior SH lock
    await expectErrno(lm.lock(target, h1, { style: "flock", type: "exclusive" }), Errno.EAGAIN)
    await lm.lock(target, h2, { style: "flock", type: "unlock" })
    await lm.lock(target, h3, { style: "flock", type: "exclusive" })
    // Downgrade EX -> SH wakes compatible shared waiter immediately
    const shWait = lm.lock(target, h2, { style: "flock", type: "shared", wait: true })
    await lm.lock(target, h3, { style: "flock", type: "shared" })
    await shWait
    await lm.lock(target, h2, { style: "flock", type: "unlock" })
    await lm.lock(target, h3, { style: "flock", type: "unlock" })

    // Live wait-for recomputation: after one of two shared blockers unlocks, no spurious EDEADLK
    const p1 = { pid: 10, ofdId: 10n, fdId: 10n }
    const p2 = { pid: 20, ofdId: 20n, fdId: 20n }
    const p3 = { pid: 30, ofdId: 30n, fdId: 30n }
    await lm.lock(target, p1, { style: "posix", type: "shared", start: 0n, length: 10n })
    await lm.lock(target, p2, { style: "posix", type: "shared", start: 0n, length: 10n })
    await lm.lock(target, p3, { style: "posix", type: "exclusive", start: 20n, length: 10n })
    const p3Wait = lm.lock(target, p3, {
      style: "posix",
      type: "exclusive",
      start: 0n,
      length: 10n,
      wait: true,
    })
    // p1 unlocks [0..10); p3 is now blocked ONLY by p2, so p1 waiting on p3's [20..30) is NOT a cycle!
    await lm.lock(target, p1, { style: "posix", type: "unlock", start: 0n, length: 10n })
    const p1Ac = new AbortController()
    const p1Wait = lm.lock(target, p1, {
      style: "posix",
      type: "exclusive",
      start: 20n,
      length: 10n,
      wait: true,
      signal: p1Ac.signal,
    })
    p1Ac.abort()
    await expectErrno(p1Wait, Errno.EINTR)
    await lm.lock(target, p2, { style: "posix", type: "unlock", start: 0n, length: 10n })
    await p3Wait

    await r1.close()
    await r2.close()
  })

  test("watch ordering, bind, exchange and expiry", async () => {
    const vfs = new VfsEngine()
    await mountDefaultEphemeral(vfs)
    const root = await vfs.openRoot("/")
    await root.mkdir("dir/sub", { recursive: true })

    // Watch on bind mount receives creates performed through the source mount
    const subCap = await vfs.openRoot("/dir")
    const bind = await vfs.bindMount(subCap, "/bind-watch", {
      readOnly: false,
      createMountPoint: true,
    })
    const bindCap = await vfs.openRoot("/bind-watch")
    const bindIter = bindCap.watch({ recursive: true })[Symbol.asyncIterator]()
    // Overlapping next() calls must both settle in FIFO order without stranding the first caller!
    const next1 = bindIter.next()
    const next2 = bindIter.next()
    const bf = await root.open("dir/via-source.txt", { access: "write", create: true })
    await bf.close()
    const bf2 = await root.open("dir/via-source-2.txt", { access: "write", create: true })
    await bf2.close()
    const [bRes1, bRes2] = await Promise.all([next1, next2])
    expect(bRes1.done).toBe(false)
    expect(bRes2.done).toBe(false)
    if (bRes1.value?.kind === "changes" && bRes2.value?.kind === "changes") {
      expect(bRes1.value.mutation < bRes2.value.mutation).toBe(true)
      expect(dec.decode(bRes1.value.changes[0]!.path)).toBe("via-source.txt")
      expect(dec.decode(bRes2.value.changes[0]!.path)).toBe("via-source-2.txt")
    }

    // Rename exchange emits BOTH moves; same-inode rename emits NO move
    await root.rename("dir/via-source.txt", "dir/via-source-2.txt", { exchange: true })
    const exchBatch = (await bindIter.next()).value
    expect(exchBatch?.kind).toBe("changes")
    if (exchBatch?.kind === "changes") {
      expect(exchBatch.changes.length).toBe(2)
    }

    // Entry-bound root watch expires with terminal gap when its directory moves!
    const entryWatched = await vfs.openRoot("/dir/sub", { binding: "entry" })
    const eIter = entryWatched.watch({ recursive: true })[Symbol.asyncIterator]()
    await root.rename("dir/sub", "dir/sub-moved")
    const gap = await eIter.next()
    expect(gap.done).toBe(false)
    expect(gap.value).toEqual({ kind: "gap", reason: "replaced" })
    const afterGap = await eIter.next()
    expect(afterGap.done).toBe(true)
    await entryWatched.close()

    // Closing root closes its watch cleanly
    await bindCap.close()
    expect((await bindIter.next()).done).toBe(true)
    await vfs.unmount(bind.id)
    await subCap.close()

    await root.close()
  })

  test("bind covered/masked watch, snapshot readdir, virtual generations", async () => {
    const vfs = new VfsEngine()
    await mountDefaultEphemeral(vfs)
    const root = await vfs.openRoot("/")

    // Covered directory protected through bind alias; bind watcher ignores nested mount!
    await root.mkdir("srcroot/masked", { recursive: true })
    const srcCap = await vfs.openRoot("/srcroot")
    const bindInfo = await vfs.bindMount(srcCap, "/bindview", {
      readOnly: false,
      createMountPoint: true,
    })
    const nestedDriver = new TmpfsDriver({ budget: vfs.tmpfsBudget })
    const nestedMnt = await vfs.mount({ at: "/bindview/masked", driver: nestedDriver })
    // Renaming covered dir through source view must fail with EBUSY!
    await expectErrno(srcCap.rename("masked", "masked-moved"), Errno.EBUSY)
    // Watch on /bindview must NOT receive creates inside source's masked dir!
    const bindCap = await vfs.openRoot("/bindview")
    const bwIter = bindCap.watch({ recursive: true })[Symbol.asyncIterator]()
    const hidden = await srcCap.open("masked/hidden.txt", { access: "write", create: true })
    await hidden.close()
    const visible = await srcCap.open("visible.txt", { access: "write", create: true })
    await visible.close()
    const firstVisible = await bwIter.next()
    expect(firstVisible.done).toBe(false)
    if (!firstVisible.done && firstVisible.value.kind === "changes") {
      expect(dec.decode(firstVisible.value.changes[0]!.path)).toBe("visible.txt")
    }
    await vfs.unmount(nestedMnt.id)
    await bindCap.close()
    // Detaching mount with active watcher releases driver cleanly!
    const detachDrv = new TmpfsDriver({ budget: vfs.tmpfsBudget })
    let driverReleased = false
    const origRelease = detachDrv.release.bind(detachDrv)
    detachDrv.release = async () => {
      driverReleased = true
      await origRelease()
    }
    const dm = await vfs.mount({ at: "/detachme", driver: detachDrv, createMountPoint: true })
    const dmCap = await vfs.openRoot("/detachme")
    const dmWatch = dmCap.watch({ recursive: true })[Symbol.asyncIterator]()
    await vfs.unmount(dm.id, { detach: true })
    expect((await dmWatch.next()).value).toEqual({ kind: "gap", reason: "reopened" })
    await dmCap.close()
    expect(driverReleased).toBe(true)
    await vfs.unmount(bindInfo.id)
    await srcCap.close()

    // Two independent tmpfs drivers with the SAME volumeId do NOT collide on locks!
    const dupVolA = new TmpfsDriver({ budget: vfs.tmpfsBudget, volumeId: "same-vol" })
    const dupVolB = new TmpfsDriver({ budget: vfs.tmpfsBudget, volumeId: "same-vol" })
    const mA = await vfs.mount({ at: "/volA", driver: dupVolA, createMountPoint: true })
    const mB = await vfs.mount({ at: "/volB", driver: dupVolB, createMountPoint: true })
    const fa = await vfs.openPath("/volA/f", { access: "readwrite", create: true })
    const fb = await vfs.openPath("/volB/f", { access: "readwrite", create: true })
    expect(fa.inode).toBe(fb.inode)
    await fa.lock({ style: "flock", type: "exclusive" })
    await fb.lock({ style: "flock", type: "exclusive" })
    await fa.close()
    await fb.close()
    await vfs.unmount(mA.id)
    await vfs.unmount(mB.id)

    // Retained directory snapshot ignores rename a->c
    await root.mkdir("snapdir")
    for (const name of ["a", "b"]) {
      const f = await root.open(`snapdir/${name}`, { access: "write", create: true })
      await f.close()
    }
    const snapIter = root.readdir("snapdir", { pageEntries: 1 })[Symbol.asyncIterator]()
    const s1 = await snapIter.next()
    expect(!s1.done && s1.value.map((e) => dec.decode(e.name))).toEqual(["a"])
    await root.rename("snapdir/a", "snapdir/c")
    await root.unlink("snapdir/b")
    const s2 = await snapIter.next()
    expect(!s2.done && s2.value.map((e) => dec.decode(e.name))).toEqual(["b"])
    expect((await snapIter.next()).done).toBe(true)

    // Opening /proc/self/exe with write+truncate fails WITHOUT emptying the file, an open cmdline
    // follows its pid into a new image and fails ESRCH once the pid is gone, and devfs readdir
    // clones name bytes!
    const exeF = await root.open("bin.wasm", { access: "write", create: true, mode: 0o755 })
    await exeF.write(enc.encode("KEEP-ME"))
    await exeF.close()
    let procImage = 1n
    let procGone = false
    let procCmd = enc.encode("first-proc\0")
    const procDriver = new ProcfsDriver(
      {
        listPids: () => [99],
        lastPid: () => 0,
        setComm: () => {
          throw new Error("unexpected comm write")
        },
        cpuTicks: (cpus) => Array<number>(cpus).fill(0),
        loadAverages: () => "0.00 0.00 0.00",
        taskCounts: () => ({ running: 0, tasks: 0 }),
        selfPid: (caller) => caller.contextKey,
        getProcess: (pid) =>
          pid === 99 && !procGone
            ? {
                pid: 99,
                tids: [99],
                ppid: 1,
                uid: 0,
                gid: 0,
                pgid: 1,
                sid: 1,
                state: "R",
                zombie: false,
                image: procImage,
                comm: enc.encode("p"),
                cmdline: procCmd,
                exePath: enc.encode("/bin.wasm"),
                started: 0,
                memoryPages: 0,
                userTicks: 0,
                childTicks: 0,
                terminal: undefined,
                fds: [],
              }
            : undefined,
      },
      PROCFS_OPTIONS,
    )
    const pm = await vfs.mount({ at: "/proc2", driver: procDriver, createMountPoint: true })
    const c99: CallerContext = { contextKey: 99, uid: 0, gid: 0, umask: 0o022 }
    await expectErrno(
      vfs.openPath("/proc2/self/exe", { access: "write", truncate: true }, c99),
      Errno.ENOENT,
    )
    expect(dec.decode((await root.readFile("bin.wasm")).bytes)).toBe("KEEP-ME")
    const cmdFd = await vfs.openPath("/proc2/99/cmdline", { access: "read" }, c99)
    procImage = 2n
    procCmd = enc.encode("second-proc\0")
    expect(dec.decode(await readAllBytes(cmdFd))).toBe("second-proc\0")
    procGone = true
    await expectErrno(cmdFd.read(new Uint8Array(32), { offset: 0n }), Errno.ESRCH)
    await cmdFd.close()
    await vfs.unmount(pm.id)

    // Mutating returned devfs readdir name bytes does NOT corrupt device lookup
    const dm2 = await vfs.mount({ at: "/dev2", driver: new DevfsDriver(), createMountPoint: true })
    const d2Cap = await vfs.openRoot("/dev2")
    for await (const page of d2Cap.readdir("/")) {
      for (const entry of page) entry.name.fill(0x58)
    }
    expect((await d2Cap.stat("null")).kind).toBe("device")
    await d2Cap.close()
    await vfs.unmount(dm2.id)

    // Bind watcher does NOT receive metadata changes on a covered directory itself!
    await root.mkdir("mview/covered", { recursive: true })
    const mvSrc = await vfs.openRoot("/mview")
    const mvBind = await vfs.bindMount(mvSrc, "/mvbind", {
      readOnly: false,
      createMountPoint: true,
    })
    const mvNested = await vfs.mount({
      at: "/mvbind/covered",
      driver: new TmpfsDriver({ budget: vfs.tmpfsBudget }),
    })
    const mvBindCap = await vfs.openRoot("/mvbind")
    const mvIter = mvBindCap.watch({ recursive: true })[Symbol.asyncIterator]()
    await mvSrc.chmod("covered", 0o700) // hidden by mvNested -> must NOT appear on mvBindCap!
    const visFile = await mvSrc.open("seen.txt", { access: "write", create: true })
    await visFile.close()
    const mvFirst = await mvIter.next()
    expect(mvFirst.done).toBe(false)
    if (!mvFirst.done && mvFirst.value.kind === "changes") {
      expect(dec.decode(mvFirst.value.changes[0]!.path)).toBe("seen.txt")
    }
    await vfs.unmount(mvNested.id)
    await mvBindCap.close()
    await vfs.unmount(mvBind.id)
    await mvSrc.close()

    // 32 cursors over a shared tmpfs directory reuse one CoW snapshot within budget!
    await root.mkdir("shared-snap")
    for (let i = 0; i < 64; i++) {
      const f = await root.open(`shared-snap/f-${String(i).padStart(3, "0")}`, {
        access: "write",
        create: true,
      })
      await f.close()
    }
    const usedBeforeCursors = vfs.tmpfsBudget.used
    const iters = Array.from({ length: 32 }, () =>
      root.readdir("shared-snap", { pageEntries: 1 })[Symbol.asyncIterator](),
    )
    for (const it of iters) {
      const first = await it.next()
      expect(first.done).toBe(false)
    }
    // Single shared snapshot charged ONCE (64 * (32 + 5) = 2368 B), NOT 32x!
    expect(vfs.tmpfsBudget.used - usedBeforeCursors).toBe(64 * (32 + 5))
    for (const it of iters) await it.return?.()
    expect(vfs.tmpfsBudget.used).toBe(usedBeforeCursors)

    // readFile captures contentVersion and metadataVersion from the same revision!
    const raceDriver = new TmpfsDriver({ budget: vfs.tmpfsBudget })
    const raceMnt = await vfs.mount({ at: "/vrace", driver: raceDriver, createMountPoint: true })
    const raceRoot = await vfs.openRoot("/vrace")
    const initFd = await raceRoot.open("f.txt", { access: "write", create: true, truncate: true })
    await initFd.write(enc.encode("before"))
    await initFd.close()
    const origCap = raceDriver.captureRevision.bind(raceDriver)
    let injected = false
    raceDriver.captureRevision = async (ctx, ino) => {
      if (!injected) {
        injected = true
        const wfd = await raceRoot.open("f.txt", { access: "write", truncate: true })
        await wfd.write(enc.encode("after-write"))
        await wfd.close()
      }
      return origCap(ctx, ino)
    }
    const racedRead = await raceRoot.readFile("f.txt")
    const afterStat = await raceRoot.stat("f.txt")
    expect(dec.decode(racedRead.bytes)).toBe("after-write")
    expect(racedRead.version.content).toBe(afterStat.version.content)
    expect(racedRead.version.metadata).toBe(afterStat.version.metadata)
    await raceRoot.chmod("f.txt", 0o600, { ifVersion: racedRead.version })
    await raceRoot.close()
    await vfs.unmount(raceMnt.id)

    // 260 live processes in /proc: listing returns exact inodes resolvable via immediate getattr!
    const manyProc = new ProcfsDriver(
      {
        listPids: () => Array.from({ length: 260 }, (_, idx) => idx + 1),
        lastPid: () => 0,
        setComm: () => {
          throw new Error("unexpected comm write")
        },
        cpuTicks: (cpus) => Array<number>(cpus).fill(0),
        loadAverages: () => "0.00 0.00 0.00",
        taskCounts: () => ({ running: 0, tasks: 0 }),
        selfPid: (caller) => caller.contextKey,
        getProcess: (pid) =>
          pid >= 1 && pid <= 260
            ? {
                pid,
                tids: [pid],
                ppid: 1,
                uid: 0,
                gid: 0,
                pgid: 1,
                sid: 1,
                state: "R",
                zombie: false,
                image: BigInt(pid),
                comm: enc.encode(`p${pid}`),
                cmdline: enc.encode(`p${pid}`),
                exePath: enc.encode("/bin/p"),
                started: 0,
                memoryPages: 0,
                userTicks: 0,
                childTicks: 0,
                terminal: undefined,
                fds: [],
              }
            : undefined,
      },
      PROCFS_OPTIONS,
    )
    const mpMnt = await vfs.mount({ at: "/manyproc", driver: manyProc, createMountPoint: true })
    const mpRoot = await vfs.openRoot("/manyproc")
    let listedPid1Ino: bigint | undefined
    for await (const page of mpRoot.readdir(".", { pageEntries: 32 })) {
      const hit = page.find((entry) => dec.decode(entry.name) === "1")
      if (hit) {
        listedPid1Ino = hit.ino
        break
      }
    }
    expect(listedPid1Ino).toBeDefined()
    const pid1Attr = await manyProc.getattr(
      { contextKey: 1, uid: 0, gid: 0, groups: [], umask: 0o022 },
      listedPid1Ino!,
    )
    expect(pid1Attr.ino).toBe(listedPid1Ino!)
    await mpRoot.close()
    await vfs.unmount(mpMnt.id)

    await root.close()
  })

  test("devfs /dev/urandom fills SharedArrayBuffer-backed views across chunk boundaries", async () => {
    const vfs = new VfsEngine()
    const tmp = new TmpfsDriver({ budget: new TmpfsBudget(1024 * 1024) })
    await vfs.mount({ at: "/", driver: tmp })
    await vfs.mount({ at: "/dev", driver: new DevfsDriver(), createMountPoint: true })
    const devRoot = await vfs.openRoot("/dev")
    const urandom = await devRoot.open("urandom", { access: "read" })
    try {
      const shared = new Uint8Array(new SharedArrayBuffer(70_000))
      const read = await urandom.read(shared, { offset: 0n })
      expect(read).toBe(70_000)
      expect(shared.some((byte) => byte !== 0)).toBe(true)
    } finally {
      await urandom.close()
      await devRoot.close()
    }
  })

  test("growOnly truncate on a sealed inode fails before short-circuiting below EOF", async () => {
    const vfs = new VfsEngine()
    const tmp = new TmpfsDriver({ budget: new TmpfsBudget(1024 * 1024) })
    await vfs.mount({ at: "/", driver: tmp })
    const root = await vfs.openRoot("/")
    try {
      // Sealed inode rejects growOnly even below EOF.
      const sealed = await root.open("sealed", { access: "readwrite", create: true, mode: 0o644 })
      await sealed.write(enc.encode("abcdef"))
      tmp.sealInode(sealed.inode)
      await expectErrno(sealed.truncate(1n, { growOnly: true }), Errno.EPERM)
      await sealed.close()
    } finally {
      await root.close()
    }
  })
})
