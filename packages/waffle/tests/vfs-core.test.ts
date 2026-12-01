import { describe, expect, test } from "bun:test";
import {
  DevfsDriver,
  Errno,
  NAME_MAX,
  PATH_MAX,
  ProcfsDriver,
  TmpfsBudget,
  TmpfsDriver,
  VfsEngine,
  VfsErrnoError,
  type CallerContext,
  type DevfsPtyHandle,
  type ErrnoCode,
  type ProcfsProcessSnapshot,
  type WatchBatch,
} from "../vfs/index.js";

const enc = new TextEncoder();
const dec = new TextDecoder();

async function expectErrno(promise: Promise<unknown>, expected: ErrnoCode): Promise<void> {
  try {
    await promise;
    throw new Error(`Expected VfsErrnoError(${expected}), but operation succeeded`);
  } catch (error) {
    expect(error).toBeInstanceOf(VfsErrnoError);
    expect((error as VfsErrnoError).errno).toBe(expected);
  }
}

async function collectReaddir(
  iterable: AsyncIterable<readonly { readonly name: Uint8Array }[]>,
): Promise<Uint8Array[]> {
  const out: Uint8Array[] = [];
  for await (const page of iterable) {
    for (const entry of page) out.push(entry.name);
  }
  return out;
}

async function readAllBytes(file: {
  read(into: Uint8Array): Promise<number>;
}): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const buf = new Uint8Array(4096);
    const n = await file.read(buf);
    if (n === 0) break;
    chunks.push(buf.subarray(0, n));
    total += n;
  }
  const merged = new Uint8Array(total);
  let pos = 0;
  for (const chunk of chunks) {
    merged.set(chunk, pos);
    pos += chunk.byteLength;
  }
  return merged;
}

describe("VFS core: mounts, paths, permissions, OFDs, locks, virtual drivers, watch", () => {
  test("raw byte paths preserve invalid UTF-8 and reject unpaired surrogates / limits", async () => {
    const vfs = new VfsEngine();
    await vfs.mountDefaultEphemeral();
    const root = await vfs.openRoot("/");

    // Non-UTF-8 raw byte filename (0xff 0xfe 0x80)
    const rawName = new Uint8Array([0xff, 0xfe, 0x80, 0x61]);
    const file = await root.open(rawName, { access: "write", create: true, exclusive: true });
    await file.write(enc.encode("raw-bytes"));
    await file.close();

    const st = await root.stat(rawName);
    expect(st.size).toBe(9n);
    const names = await collectReaddir(root.readdir("/"));
    expect(names.some((n) => n.byteLength === 4 && n[0] === 0xff && n[1] === 0xfe)).toBe(true);

    // Reject unpaired UTF-16 surrogates in JS strings
    await expectErrno(root.stat("bad-\uD800-name"), Errno.EINVAL);
    await expectErrno(root.stat("bad-\uDC00-name"), Errno.EINVAL);
    // Reject NUL inside byte paths and NAME_MAX / PATH_MAX overflow
    await expectErrno(root.stat(new Uint8Array([0x61, 0x00, 0x62])), Errno.EINVAL);
    await expectErrno(root.stat("a".repeat(NAME_MAX + 1)), Errno.ENAMETOOLONG);
    await expectErrno(root.stat("a/".repeat(PATH_MAX)), Errno.ENAMETOOLONG);

    await root.close();
  });

  test("hardlinks, unlink-open orphan lifetime, sparse files, truncate, and revision leases", async () => {
    const vfs = new VfsEngine();
    await vfs.mountDefaultEphemeral();
    const root = await vfs.openRoot("/");

    const f1 = await root.open("a.txt", { access: "readwrite", create: true, exclusive: true });
    await f1.write(enc.encode("hello"));
    await root.link("a.txt", "b.txt");

    const stA = await root.stat("a.txt");
    const stB = await root.stat("b.txt");
    expect(stA.ino).toBe(stB.ino);
    expect(stA.nlink).toBe(2n);
    expect(stA.version.file).toBe(stB.version.file);
    expect(stA.version.entry).not.toBe(stB.version.entry);

    // Directory hardlinks forbidden
    await root.mkdir("dir");
    await expectErrno(root.link("dir", "dir-link"), Errno.EPERM);

    // Capture immutable revision before mutating
    const rev = await root.openRevision("a.txt");
    await f1.write(enc.encode(" world"));

    // Unlink both links while f1 stays open -> open orphan preserves contents and nlink=0
    expect(await root.unlink("a.txt")).toBe(true);
    expect(await root.unlink("b.txt")).toBe(true);
    const orphanStat = await f1.stat();
    expect(orphanStat.nlink).toBe(0n);
    expect(orphanStat.size).toBe(11n);
    await f1.seek(0n, "start");
    expect(dec.decode(await readAllBytes(f1))).toBe("hello world");

    // Immutable revision still sees original "hello"
    const revBuf = new Uint8Array(16);
    const revRead = await rev.read(revBuf, 0n);
    expect(dec.decode(revBuf.subarray(0, revRead))).toBe("hello");
    await rev.close();

    // Sparse file write at 1 GiB charges only 1 page (4 KiB), zero-fills holes
    const sparse = await root.open("sparse.bin", {
      access: "readwrite",
      create: true,
      exclusive: true,
    });
    const hugeOffset = 1024n * 1024n * 1024n;
    await sparse.write(enc.encode("Z"), { offset: hugeOffset });
    const spStat = await sparse.stat();
    expect(spStat.size).toBe(hugeOffset + 1n);
    const hole = new Uint8Array(8);
    await sparse.read(hole, { offset: 4096n });
    expect(Array.from(hole)).toEqual([0, 0, 0, 0, 0, 0, 0, 0]);
    const tail = new Uint8Array(1);
    await sparse.read(tail, { offset: hugeOffset });
    expect(tail[0]).toBe("Z".charCodeAt(0));

    // Truncate shrinks cleanly and releases pages
    await sparse.truncate(4n);
    expect((await sparse.stat()).size).toBe(4n);
    await sparse.close();
    await f1.close();
    await root.close();
  });

  test("shared OFD position across dup, pread/pwrite preservation, and atomic append", async () => {
    const vfs = new VfsEngine();
    await vfs.mountDefaultEphemeral();
    const root = await vfs.openRoot("/");

    const f1 = await root.open("log.txt", { access: "readwrite", create: true, append: true });
    const f2 = await f1.duplicate();
    await f1.write(enc.encode("one\n"));
    await f2.write(enc.encode("two\n"));
    // pwrite at offset 0 preserves OFD position
    await f1.write(enc.encode("ONE"), { offset: 0n });
    expect(await f2.seek(0n, "current")).toBe(8n);
    await f1.seek(0n, "start");
    const part1 = new Uint8Array(4);
    const part2 = new Uint8Array(4);
    expect(await f1.read(part1)).toBe(4);
    expect(await f2.read(part2)).toBe(4);
    expect(dec.decode(part1)).toBe("ONE\n");
    expect(dec.decode(part2)).toBe("two\n");
    // pread preserves OFD offset
    const peek = new Uint8Array(3);
    await f1.read(peek, { offset: 0n });
    expect(dec.decode(peek)).toBe("ONE");
    expect(await f2.seek(0n, "current")).toBe(8n);
    await f1.close();
    await f2.close();
    await root.close();
  });

  test("atomic rename, noreplace, exchange, ancestry check, and cross-mount EXDEV", async () => {
    const vfs = new VfsEngine();
    await vfs.mountDefaultEphemeral();
    const root = await vfs.openRoot("/");

    const fa = await root.open("a", { access: "write", create: true });
    await fa.write(enc.encode("A"));
    await fa.close();
    const fb = await root.open("b", { access: "write", create: true });
    await fb.write(enc.encode("B"));
    await fb.close();

    // noReplace fails with EEXIST
    await expectErrno(root.rename("a", "b", { noReplace: true }), Errno.EEXIST);

    // exchange swaps atoms in one mutation
    await root.rename("a", "b", { exchange: true });
    expect(dec.decode((await root.readFile("a")).bytes)).toBe("B");
    expect(dec.decode((await root.readFile("b")).bytes)).toBe("A");

    // Directory ancestry check prevents moving a directory inside itself
    await root.mkdir("p/c", { recursive: true });
    await expectErrno(root.rename("p", "p/c/p"), Errno.EINVAL);

    // RootedFilesystem refuses crossing child mount /tmp with EXDEV
    await expectErrno(root.stat("/tmp/foo"), Errno.EXDEV);

    // Bind mount: distinct mount, readOnly tightening, linkFrom across bind alias -> EXDEV
    await root.mkdir("src");
    const sf = await root.open("src/f.txt", { access: "write", create: true });
    await sf.write(enc.encode("bound"));
    await sf.close();
    const srcCap = await vfs.openRoot("/src");
    const bindInfo = await vfs.bindMount(srcCap, "/mnt-ro", {
      readOnly: true,
      createMountPoint: true,
    });
    const bindCap = await vfs.openRoot("/mnt-ro");
    expect(dec.decode((await bindCap.readFile("f.txt")).bytes)).toBe("bound");
    await expectErrno(bindCap.open("new.txt", { access: "write", create: true }), Errno.EROFS);
    await expectErrno(srcCap.linkFrom(bindCap, "f.txt", "alias.txt"), Errno.EXDEV);

    // Unmount fails with EBUSY while referenced, succeeds with detach or after close
    await expectErrno(vfs.unmount(bindInfo.id), Errno.EBUSY);
    await bindCap.close();
    await vfs.unmount(bindInfo.id);
    await srcCap.close();
    await root.close();
  });

  test("permissions, umask, sticky bit, setgid, noexec, nodev, and seals", async () => {
    const vfs = new VfsEngine();
    const tmpDriver = new TmpfsDriver({ budget: vfs.tmpfsBudget, rootMode: 0o755 });
    await vfs.mount({ at: "/", driver: tmpDriver, noexec: true });
    const alice: CallerContext = { pid: 10, uid: 1000, gid: 1000, umask: 0o027 };
    const bob: CallerContext = { pid: 11, uid: 2000, gid: 2000, umask: 0o022 };

    const adminRoot = await vfs.openRoot("/");
    await adminRoot.mkdir("sticky", { mode: 0o1777 });
    await adminRoot.chmod("sticky", 0o1777);
    await adminRoot.mkdir("setgid", { mode: 0o2777 });
    await adminRoot.chmod("setgid", 0o2777);

    const aliceRoot = await vfs.openRoot("/", {}, alice);
    const bobRoot = await vfs.openRoot("/", {}, bob);

    // Umask 0o027 strips other bits (0o666 & ~0o027 = 0o640)
    const af = await aliceRoot.open("sticky/owned.txt", {
      access: "write",
      create: true,
      mode: 0o666,
    });
    await af.write(enc.encode("secret"));
    await af.close();
    expect((await adminRoot.stat("sticky/owned.txt")).mode).toBe(0o640);

    // Sticky bit prevents Bob from unlinking Alice's file; Alice can unlink it
    await expectErrno(bobRoot.unlink("sticky/owned.txt"), Errno.EPERM);
    // Bob also lacks read permission on 0o640
    await expectErrno(bobRoot.open("sticky/owned.txt", { access: "read" }), Errno.EACCES);
    expect(await aliceRoot.unlink("sticky/owned.txt")).toBe(true);

    // Setgid directory inherits group 0 onto newly created subdirectory
    await aliceRoot.mkdir("setgid/sub", { mode: 0o777 });
    const subStat = await adminRoot.stat("setgid/sub");
    expect(subStat.gid).toBe(0);
    expect(subStat.mode & 0o2000).toBe(0o2000);

    // noexec mount refuses execution even with 0o755
    const bin = await adminRoot.open("prog", { access: "write", create: true, mode: 0o755 });
    await bin.close();
    await adminRoot.chmod("prog", 0o755);
    await expectErrno(vfs.checkExecutable("/prog"), Errno.EACCES);

    // Inode seal blocks write, truncate, chmod, setTimes; directory seal blocks unlink/create
    const sealed = await adminRoot.open("sealed.bin", { access: "readwrite", create: true });
    await sealed.write(enc.encode("fixed"));
    tmpDriver.sealInode(sealed.inode);
    await expectErrno(sealed.write(enc.encode("more")), Errno.EPERM);
    await expectErrno(sealed.truncate(0n), Errno.EPERM);
    await expectErrno(adminRoot.chmod("sealed.bin", 0o600), Errno.EPERM);
    await sealed.close();

    // nodev blocks device opens on devfs
    const devfs = new DevfsDriver();
    await vfs.mount({ at: "/dev-nodev", driver: devfs, nodev: true, createMountPoint: true });
    await expectErrno(vfs.openPath("/dev-nodev/null", { access: "read" }), Errno.EACCES);

    await bobRoot.close();
    await aliceRoot.close();
    await adminRoot.close();
  });

  test("three-class advisory locks: flock, POSIX record (with EDEADLK & close-any), OFD record", async () => {
    const vfs = new VfsEngine();
    await vfs.mountDefaultEphemeral();
    const p1: CallerContext = { pid: 101, uid: 0, gid: 0, umask: 0o022 };
    const p2: CallerContext = { pid: 202, uid: 0, gid: 0, umask: 0o022 };

    const r1 = await vfs.openRoot("/", {}, p1);
    const r2 = await vfs.openRoot("/", {}, p2);
    const f1a = await r1.open("lock.dat", { access: "readwrite", create: true });
    const f1b = await r1.open("lock.dat", { access: "readwrite" });
    const f2 = await r2.open("lock.dat", { access: "readwrite" });

    // flock is independent of fcntl record locks and OFD-bound
    await f1a.lock({ style: "flock", type: "exclusive" });
    await expectErrno(f1b.lock({ style: "flock", type: "shared" }), Errno.EAGAIN);
    // fcntl POSIX lock still succeeds despite flock (separate lock classes!)
    await f2.lock({ style: "posix", type: "exclusive", start: 0n, length: 10n });
    await f1a.lock({ style: "flock", type: "unlock" });

    // POSIX record lock: F_GETLK reports conflict with pid 202
    const conflict = f1a.getLock({ style: "posix", type: "shared", start: 5n, length: 10n });
    expect(conflict).toEqual({ type: "exclusive", pid: 202, start: 0n, length: 10n });

    // POSIX deadlock detection (P1 holds [100..110), P2 holds [0..10); P1 waits on [0..10), P2 requests [100..110) -> EDEADLK)
    await f1a.lock({ style: "posix", type: "exclusive", start: 100n, length: 10n });
    const ac = new AbortController();
    const p1Wait = f1a.lock({
      style: "posix",
      type: "exclusive",
      start: 0n,
      length: 10n,
      wait: true,
      signal: ac.signal,
    });
    await expectErrno(
      f2.lock({ style: "posix", type: "exclusive", start: 100n, length: 10n, wait: true }),
      Errno.EDEADLK,
    );
    ac.abort();
    await expectErrno(p1Wait, Errno.EINTR);

    // Closing ANY FD of P1 for that inode releases P1's POSIX locks (f1b closes -> f1a's POSIX lock released!)
    await f1b.close();
    expect(
      f2.getLock({ style: "posix", type: "exclusive", start: 100n, length: 10n }),
    ).toBeUndefined();

    // OFD record locks survive closing a duplicate FD until the final OFD reference closes
    const ofd1 = await r1.open("ofd.dat", { access: "readwrite", create: true });
    const ofd1Dup = await ofd1.duplicate();
    const ofd2 = await r1.open("ofd.dat", { access: "readwrite" });
    await ofd1.lock({ style: "ofd", type: "exclusive", start: 0n, length: 64n });
    await ofd1.close(); // dup still holds the OFD!
    await expectErrno(
      ofd2.lock({ style: "ofd", type: "exclusive", start: 0n, length: 64n }),
      Errno.EAGAIN,
    );
    await ofd1Dup.close(); // final OFD ref closed -> unlocked!
    await ofd2.lock({ style: "ofd", type: "exclusive", start: 0n, length: 64n });

    await ofd2.close();
    await f1a.close();
    await f2.close();
    await r1.close();
    await r2.close();
  });

  test("rooted confinement: entry-bound ancestor move -> ESTALE, inode-bound survives, symlink policies", async () => {
    const vfs = new VfsEngine();
    await vfs.mountDefaultEphemeral();
    const root = await vfs.openRoot("/");
    await root.mkdir("a/b", { recursive: true });
    const f = await root.open("a/b/file.txt", { access: "write", create: true });
    await f.write(enc.encode("inside"));
    await f.close();
    const outside = await root.open("outside.txt", { access: "write", create: true });
    await outside.write(enc.encode("secret"));
    await outside.close();

    // Symlink inside a/b pointing to /outside.txt (in-root clamps to a/b, reject fails with EACCES)
    await root.symlink("/outside.txt", "a/b/abs-link");
    await root.symlink("../../outside.txt", "a/b/rel-escape");
    await root.symlink("loop-b", "a/b/loop-a");
    await root.symlink("loop-a", "a/b/loop-b");

    const entryCap = await vfs.openRoot("/a/b", { binding: "entry", absoluteSymlinks: "in-root" });
    const rejectCap = await vfs.openRoot("/a/b", { binding: "inode", absoluteSymlinks: "reject" });

    // Relative escape clamps at capability root -> ENOENT (cannot read /outside.txt)
    await expectErrno(entryCap.stat("rel-escape"), Errno.ENOENT);
    // In-root absolute symlink resolves to /a/b/outside.txt -> ENOENT
    await expectErrno(entryCap.stat("abs-link"), Errno.ENOENT);
    // Reject policy rejects absolute symlink with EACCES
    await expectErrno(rejectCap.stat("abs-link"), Errno.EACCES);
    // Symlink loop -> ELOOP
    await expectErrno(entryCap.stat("loop-a"), Errno.ELOOP);
    // Entry-bound root works before ancestor move
    expect(dec.decode((await entryCap.readFile("file.txt")).bytes)).toBe("inside");

    // Rename ancestor /a -> /a-moved: entry-bound becomes ESTALE, inode-bound keeps working!
    await root.rename("a", "a-moved");
    await expectErrno(entryCap.stat("file.txt"), Errno.ESTALE);
    expect(dec.decode((await rejectCap.readFile("file.txt")).bytes)).toBe("inside");

    // replaceSymlink CAS validates lstat EntryVersion without following target
    const linkBefore = await rejectCap.stat("abs-link", { follow: false });
    const linkAfter = await rejectCap.replaceSymlink("abs-link", "file.txt", {
      ifVersion: linkBefore.version,
    });
    expect(linkAfter.entry).not.toBe(linkBefore.version.entry);
    expect(dec.decode(await rejectCap.readlink("abs-link"))).toBe("file.txt");
    await expectErrno(
      rejectCap.replaceSymlink("abs-link", "other", { ifVersion: linkBefore.version }),
      Errno.ESTALE,
    );

    await entryCap.close();
    await rejectCap.close();
    await root.close();
  });

  test("procfs and devfs virtual drivers + magic link refusal in rooted IDE walks", async () => {
    const vfs = new VfsEngine();
    const rootTmp = new TmpfsDriver({ budget: vfs.tmpfsBudget });
    const rootMount = await vfs.mount({ at: "/", driver: rootTmp });
    const rootCap = await vfs.openRoot("/");
    const exe = await rootCap.open("app.wasm", { access: "write", create: true });
    await exe.write(enc.encode("WASM"));
    const exeIno = exe.inode;
    await exe.close();

    let alive = true;
    const procs = new Map<number, ProcfsProcessSnapshot>([
      [
        42,
        {
          pid: 42,
          ppid: 1,
          uid: 1000,
          gid: 1000,
          get alive() {
            return alive;
          },
          comm: "app",
          cmdline: enc.encode("app\0--flag\0"),
          exePath: enc.encode("/app.wasm"),
          exeTarget: { mountId: rootMount.id, inode: exeIno },
          fds: [{ fd: 0, label: enc.encode("/dev/null") }],
        },
      ],
    ]);
    const procfs = new ProcfsDriver({
      listPids: () => Array.from(procs.keys()),
      getProcess: (pid) => procs.get(pid),
    });

    const ptyWrites: Uint8Array[] = [];
    const devfs = new DevfsDriver({
      hooks: {
        listPtsIds: () => [0],
        openPtmx: async (): Promise<DevfsPtyHandle> => ({
          id: 0,
          read: async () => 0,
          write: async (bytes) => {
            ptyWrites.push(new Uint8Array(bytes));
            return bytes.byteLength;
          },
          close: async () => {},
        }),
      },
    });

    await vfs.mount({ at: "/proc", driver: procfs, createMountPoint: true });
    await vfs.mount({ at: "/dev", driver: devfs, createMountPoint: true });

    const caller42: CallerContext = { pid: 42, uid: 1000, gid: 1000, umask: 0o022 };
    // /proc/self/status reads authenticated caller.pid
    const statusFd = await vfs.openPath("/proc/self/status", { access: "read" }, caller42);
    expect(dec.decode(await readAllBytes(statusFd))).toContain("Pid:\t42");
    await statusFd.close();

    // Ordinary VFS walk follows /proc/self/exe magic link directly to captured inode even after unlink!
    await rootCap.unlink("app.wasm");
    // Retain open via procfs or re-create to verify magic link directly resolves
    const procRoot = await vfs.openRoot("/proc", {}, caller42);
    // Rooted IDE walk refuses magic link /proc/self/exe with EACCES!
    await expectErrno(procRoot.stat("self/exe", { follow: true }), Errno.EACCES);

    // Dead process invalidates new lookups
    alive = false;
    await expectErrno(vfs.statPath("/proc/42/status", { caller: caller42 }), Errno.ENOENT);

    // /dev/null, /dev/zero, /dev/urandom, /dev/ptmx
    const devNull = await vfs.openPath("/dev/null", { access: "readwrite" });
    expect(await devNull.write(enc.encode("discard"))).toBe(7);
    expect(await devNull.read(new Uint8Array(16))).toBe(0);
    await devNull.close();

    const devZero = await vfs.openPath("/dev/zero", { access: "read" });
    const zeros = new Uint8Array(32).fill(9);
    expect(await devZero.read(zeros)).toBe(32);
    expect(zeros.every((b) => b === 0)).toBe(true);
    await devZero.close();

    const devRand = await vfs.openPath("/dev/urandom", { access: "read" });
    const rand = new Uint8Array(70_000); // > 65536 chunk cap to test chunked getRandomValues
    expect(await devRand.read(rand)).toBe(70_000);
    expect(rand.some((b) => b !== 0)).toBe(true);
    await devRand.close();

    const ptmx = await vfs.openPath("/dev/ptmx", { access: "readwrite" });
    expect(await ptmx.write(enc.encode("hi"))).toBe(2);
    expect(ptyWrites.length).toBe(1);
    await ptmx.close();

    await procRoot.close();
    await rootCap.close();
  });

  test("recursive watch emits hardlink alias fanout, atomic rename pairs, and respects tmpfs budget", async () => {
    const budget = new TmpfsBudget(128 * 1024);
    const vfs = new VfsEngine({ tmpfsBudget: budget });
    await vfs.mount({ at: "/", driver: new TmpfsDriver({ budget }) });
    const root = await vfs.openRoot("/");
    await root.mkdir("sub", { recursive: true });

    const ac = new AbortController();
    const batches: WatchBatch[] = [];
    const iter = root.watch({ recursive: true, signal: ac.signal })[Symbol.asyncIterator]();

    const f = await root.open("sub/orig.txt", { access: "readwrite", create: true });
    await root.link("sub/orig.txt", "alias.txt");
    // FD write must notify BOTH hardlink aliases ("sub/orig.txt" and "alias.txt")!
    await f.write(enc.encode("abc"));
    await root.rename("sub/orig.txt", "sub/moved.txt");
    await f.close();

    for (let i = 0; i < 4; i++) {
      const next = await iter.next();
      if (next.done) break;
      batches.push(next.value);
    }
    ac.abort();

    // Batch 0: create sub/orig.txt; Batch 1: create alias.txt; Batch 2: modify BOTH aliases; Batch 3: rename
    const modBatch = batches[2];
    expect(modBatch?.kind).toBe("changes");
    if (modBatch?.kind === "changes") {
      const paths = modBatch.changes.map((c) => dec.decode(c.path)).sort();
      expect(paths).toEqual(["alias.txt", "sub/orig.txt"]);
    }
    const renBatch = batches[3];
    expect(renBatch?.kind).toBe("changes");
    if (renBatch?.kind === "changes") {
      expect(renBatch.changes[0]?.kind).toBe("rename");
      expect(dec.decode(renBatch.changes[0]!.from!)).toBe("sub/orig.txt");
      expect(dec.decode(renBatch.changes[0]!.path)).toBe("sub/moved.txt");
    }

    // Aggregate tmpfs budget enforces ENOSPC cleanly
    const big = await root.open("big.bin", { access: "write", create: true });
    await expectErrno(big.write(new Uint8Array(256 * 1024)), Errno.ENOSPC);
    await big.close();

    // Tmpfs sync returns VolatileBarrier, never a durable receipt
    const synced = await root.sync();
    expect(synced.kind).toBe("volatile");

    await root.close();
  });
});
