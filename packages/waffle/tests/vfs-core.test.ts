import { mountDefaultEphemeral } from "./fixtures/ephemeral-mounts.js";
import { describe, expect, test } from "bun:test";
import {
  DevfsDriver,
  Errno,
  MAX_FILE_SIZE,
  NAME_MAX,
  PATH_MAX,
  ProcfsDriver,
  TmpfsBudget,
  TmpfsDriver,
  VfsEngine,
  VfsErrnoError,
  VfsLockManager,
  type CallerContext,
  type DevfsPtyHandle,
  type ErrnoCode,
  type FilesystemDriver,
  type ProcfsProcessSnapshot,
  type VfsRootedFilesystem,
  type WatchBatch,
} from "../vfs/index.js";
import { ACCESS_EXEC, checkInodeAccess } from "../vfs/permissions.js";
import { ROOT_CALLER } from "../vfs/types.js";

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
    await mountDefaultEphemeral(vfs);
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
    await mountDefaultEphemeral(vfs);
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
    await mountDefaultEphemeral(vfs);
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
    await mountDefaultEphemeral(vfs);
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

    // noexec mount refuses execution even with 0o755 (created directly with 0o755, no chmod needed!)
    const bin = await adminRoot.open("prog", { access: "write", create: true, mode: 0o755 });
    await bin.close();
    expect((await adminRoot.stat("prog")).mode).toBe(0o755);
    const prog = await tmpDriver.lookup(ROOT_CALLER, tmpDriver.rootInode, enc.encode("prog"));
    const mountFlags = { readOnly: false, noexec: true, nodev: false };
    expect(() => checkInodeAccess(ROOT_CALLER, prog!.inode, ACCESS_EXEC, mountFlags)).toThrow(
      "noexec",
    );

    // Ordinary user creating a writable FD with mode 0o000 succeeds at creation time,
    // while reopening that existing file checks mode and fails with EACCES.
    const zeroFd = await aliceRoot.open("sticky/mode000.txt", {
      access: "write",
      create: true,
      mode: 0o000,
    });
    expect(await zeroFd.write(enc.encode("created"))).toBe(7);
    await zeroFd.close();
    expect((await adminRoot.stat("sticky/mode000.txt")).mode).toBe(0o000);
    await expectErrno(aliceRoot.open("sticky/mode000.txt", { access: "write" }), Errno.EACCES);
    await aliceRoot.unlink("sticky/mode000.txt");

    // Symlink in setgid directory inherits parent group, and non-root chmod strips S_ISUID
    await aliceRoot.symlink("sub", "setgid/sym");
    expect((await adminRoot.stat("setgid/sym", { follow: false })).gid).toBe(0);
    const chmodTarget = await aliceRoot.open("sticky/suid.txt", {
      access: "write",
      create: true,
      mode: 0o644,
    });
    await chmodTarget.close();
    await aliceRoot.chmod("sticky/suid.txt", 0o6755);
    expect((await adminRoot.stat("sticky/suid.txt")).mode & 0o4000).toBe(0);
    await aliceRoot.unlink("sticky/suid.txt");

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
    await mountDefaultEphemeral(vfs);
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
    await mountDefaultEphemeral(vfs);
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
    await vfs.mount({ at: "/", driver: rootTmp });
    const rootCap = await vfs.openRoot("/");
    const exe = await rootCap.open("app.wasm", { access: "write", create: true, mode: 0o755 });
    await exe.write(enc.encode("WASM-V1"));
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
          generation: 7n,
          get alive() {
            return alive;
          },
          comm: "app",
          cmdline: enc.encode("app\0--flag\0"),
          exePath: enc.encode("/app.wasm"),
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
        listPts: () => [{ id: 0, uid: 1000, gid: 1000, mode: 0o620, generation: 3n }],
        openPtmx: async (): Promise<DevfsPtyHandle> => ({
          id: 0,
          read: async () => 0,
          write: async (bytes) => {
            ptyWrites.push(new Uint8Array(bytes));
            return bytes.byteLength;
          },
          close: async () => {},
        }),
        openPts: async (_ctx, id): Promise<DevfsPtyHandle> => ({
          id,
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

    // /proc/self/exe names the executable, but no live image stands behind the magic link
    await expectErrno(vfs.openPath("/proc/self/exe", { access: "read" }, caller42), Errno.ENOENT);

    // BOM-prefixed virtual names must NOT match literal device/proc names (raw byte comparison!)
    const bomNull = new Uint8Array([0xef, 0xbb, 0xbf, 0x6e, 0x75, 0x6c, 0x6c]);
    const devRoot = await vfs.openRoot("/dev");
    await expectErrno(devRoot.stat(bomNull), Errno.ENOENT);
    await devRoot.close();

    // Non-root PTS slave owner passes permission check and opens /dev/pts/0!
    const ptsFd = await vfs.openPath("/dev/pts/0", { access: "readwrite" }, caller42);
    expect(await ptsFd.write(enc.encode("pts"))).toBe(3);
    await ptsFd.close();

    const procRoot = await vfs.openRoot("/proc", {}, caller42);
    // Rooted IDE walk refuses magic link /proc/self/exe with EACCES!
    await expectErrno(procRoot.stat("self/exe", { follow: true }), Errno.EACCES);
    // A root that refuses every symlink refuses a magic link the same way, with ELOOP.
    const strictProc = await vfs.openRoot("/proc", { symlinks: "reject" }, caller42);
    await expectErrno(strictProc.stat("42/exe", { follow: true }), Errno.ELOOP);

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
    expect(ptyWrites.length).toBe(2);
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

  test("regression #1/#2/#3: serialized commit agreement, full EntryVersion CAS, and unified path rules", async () => {
    const vfs = new VfsEngine();
    await mountDefaultEphemeral(vfs);
    const root = await vfs.openRoot("/");

    // Concurrent non-exclusive O_CREAT opens on an absent file must BOTH succeed cleanly!
    const [o1, o2] = await Promise.all([
      root.open("race.txt", { access: "readwrite", create: true }),
      root.open("race.txt", { access: "readwrite", create: true }),
    ]);
    expect(o1.inode).toBe(o2.inode);
    await o1.close();
    await o2.close();

    // Full 4-field EntryVersion CAS on unlink catches content & metadata mutations
    const beforeWrite = await root.stat("race.txt");
    const wf = await root.open("race.txt", { access: "write" });
    await wf.write(enc.encode("mutated"));
    await wf.close();
    await expectErrno(root.unlink("race.txt", { ifVersion: beforeWrite.version }), Errno.ESTALE);

    // replaceSymlink rejects nonempty directory unconditionally (never discards children)
    await root.mkdir("keepdir");
    const kf = await root.open("keepdir/child.txt", { access: "write", create: true });
    await kf.write(enc.encode("safe"));
    await kf.close();
    await expectErrno(root.replaceSymlink("keepdir", "elsewhere"), Errno.EISDIR);
    expect(dec.decode((await root.readFile("keepdir/child.txt")).bytes)).toBe("safe");

    // Trailing slash on unlink of a regular file fails with ENOTDIR instead of deleting it
    await expectErrno(root.unlink("race.txt/"), Errno.ENOTDIR);
    expect((await root.stat("race.txt")).kind).toBe("file");

    // Rooted write-open refuses following a final symlink by default (ELOOP)
    await root.symlink("race.txt", "sym-to-race");
    await expectErrno(root.open("sym-to-race", { access: "write" }), Errno.ELOOP);
    // Explicit noFollow: false allows following final symlink
    const followed = await root.open("sym-to-race", { access: "read", noFollow: false });
    expect(dec.decode(await readAllBytes(followed))).toBe("mutated");
    await followed.close();

    // Ordinary non-exclusive O_CREAT on a dangling symlink creates its permitted target
    await root.symlink("dangling-target.txt", "dangling");
    const createdViaLink = await vfs.openPath("/dangling", { access: "write", create: true });
    await createdViaLink.write(enc.encode("via-dangling"));
    await createdViaLink.close();
    expect(dec.decode((await root.readFile("dangling-target.txt")).bytes)).toBe("via-dangling");

    // Rooted recursive mkdir refuses crossing into child mount /tmp with EXDEV
    await expectErrno(root.mkdir("tmp/nested/dir", { recursive: true }), Errno.EXDEV);

    // Controlled interleave between lookup and apply: async driver pauses before apply
    const inner = new TmpfsDriver({ budget: vfs.tmpfsBudget });
    let releaseLookup!: () => void;
    let pausedResolve!: () => void;
    const paused = new Promise<void>((r) => {
      pausedResolve = r;
    });
    const gate = new Promise<void>((r) => {
      releaseLookup = r;
    });
    let interceptOnce = true;
    const asyncDriver: FilesystemDriver = {
      kind: inner.kind,
      volumeId: inner.volumeId,
      devId: inner.devId,
      rootInode: inner.rootInode,
      readOnlyDriver: inner.readOnlyDriver,
      lookup: async (ctx, dir, name) => {
        const res = await inner.lookup(ctx, dir, name);
        if (interceptOnce && dec.decode(name) === "victim.txt" && res) {
          interceptOnce = false;
          pausedResolve();
          await gate;
        }
        return res;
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
    };
    const mInfo = await vfs.mount({
      at: "/interleave",
      driver: asyncDriver,
      createMountPoint: true,
    });
    const iRoot = await vfs.openRoot("/interleave");
    const vf = await iRoot.open("victim.txt", { access: "write", create: true });
    await vf.close();
    const unlinkPromise = iRoot.unlink("victim.txt");
    await paused;
    // Swap victim.txt directly in inner driver while unlink is paused after lookup
    await inner.apply(
      { pid: 1, uid: 0, gid: 0, umask: 0 },
      {
        kind: "unlink",
        parent: inner.rootInode,
        name: enc.encode("victim.txt"),
      },
    );
    await inner.apply(
      { pid: 1, uid: 0, gid: 0, umask: 0 },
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
    );
    releaseLookup();
    // Stale commit must reject with ESTALE instead of deleting the replacement inode!
    await expectErrno(unlinkPromise, Errno.ESTALE);
    expect((await iRoot.stat("victim.txt")).kind).toBe("file");
    await iRoot.close();
    await vfs.unmount(mInfo.id);
    await root.close();
  });

  test("regression #4/#5: mount/bind/revision lifetimes, stacked mounts, serialized OFD dup I/O", async () => {
    const vfs = new VfsEngine();
    await mountDefaultEphemeral(vfs);
    const root = await vfs.openRoot("/");

    // Bind mount survives unmounting the source mount (shared driver refcount + pinned root inode)
    const srcDriver = new TmpfsDriver({ budget: vfs.tmpfsBudget });
    const srcMount = await vfs.mount({ at: "/srcmnt", driver: srcDriver, createMountPoint: true });
    const srcRoot = await vfs.openRoot("/srcmnt");
    const f = await srcRoot.open("data.txt", { access: "write", create: true });
    await f.write(enc.encode("survives-unmount"));
    await f.close();
    const bindInfo = await vfs.bindMount(srcRoot, "/boundmnt", {
      readOnly: true,
      createMountPoint: true,
    });
    await srcRoot.close();
    await vfs.unmount(srcMount.id); // source unmounted, bind MUST stay readable!
    const bindRoot = await vfs.openRoot("/boundmnt");
    expect(dec.decode((await bindRoot.readFile("data.txt")).bytes)).toBe("survives-unmount");

    // Forged structural capability handle is rejected with EINVAL
    const forged = {
      mountId: bindInfo.id,
      volume: srcDriver.volumeId,
      rootInode: 1n,
    } as unknown as VfsRootedFilesystem;
    await expectErrno(
      vfs.bindMount(forged, "/forged", { readOnly: true, createMountPoint: true }),
      Errno.EINVAL,
    );

    // Renaming an active covered mountpoint fails with EBUSY
    await expectErrno(root.rename("boundmnt", "moved-mnt"), Errno.EBUSY);

    // Detaching a mount with a live RevisionReader keeps RevisionReader working until close()
    const rev = await bindRoot.openRevision("data.txt");
    await bindRoot.close();
    await vfs.unmount(bindInfo.id, { detach: true });
    const revBuf = new Uint8Array(16);
    expect(await rev.read(revBuf, 0n)).toBe(16);
    expect(dec.decode(revBuf)).toBe("survives-unmount");
    await rev.close();

    // Stacked mounts at the same path are all crossed cleanly
    const d1 = new TmpfsDriver({ budget: vfs.tmpfsBudget });
    const d2 = new TmpfsDriver({ budget: vfs.tmpfsBudget });
    const m1 = await vfs.mount({ at: "/stack", driver: d1, createMountPoint: true });
    const m2 = await vfs.mount({ at: "/stack", driver: d2 });
    const topFd = await vfs.openPath("/stack/top.txt", { access: "write", create: true });
    await topFd.write(enc.encode("top"));
    await topFd.close();
    expect((await vfs.statPath("/stack/top.txt")).kind).toBe("file");
    await vfs.unmount(m2.id);
    await expectErrno(vfs.statPath("/stack/top.txt"), Errno.ENOENT);
    await vfs.unmount(m1.id);

    // Concurrent reads & writes through duplicated OFD descriptors serialize on shared offset
    const dupA = await root.open("conc.txt", { access: "readwrite", create: true });
    const dupB = await dupA.duplicate();
    await Promise.all([dupA.write(enc.encode("A")), dupB.write(enc.encode("B"))]);
    await dupA.seek(0n, "start");
    const r1 = new Uint8Array(1);
    const r2 = new Uint8Array(1);
    await Promise.all([dupA.read(r1), dupB.read(r2)]);
    expect([dec.decode(r1), dec.decode(r2)].sort()).toEqual(["A", "B"]);
    expect((await dupA.stat()).size).toBe(2n);
    await dupA.close();
    await dupB.close();

    // Rejecting PTY close still releases mount & inode refs cleanly (mount can unmount without EBUSY)
    const badPtyDev = new DevfsDriver({
      hooks: {
        openPtmx: async () => ({
          id: 9,
          read: async () => 0,
          write: async (b) => b.byteLength,
          close: async () => {
            throw new Error("pty close boom");
          },
        }),
      },
    });
    const devMnt = await vfs.mount({ at: "/baddev", driver: badPtyDev, createMountPoint: true });
    const ptyFd = await vfs.openPath("/baddev/ptmx", { access: "readwrite" });
    await expect(ptyFd.close()).rejects.toThrow("pty close boom");
    await vfs.unmount(devMnt.id);

    await root.close();
  });

  test("regression #6: isolated tmpfs locks, closed waiter cancel, Linux flock conversion, live EDEADLK", async () => {
    const vfs = new VfsEngine();
    const t1 = new TmpfsDriver({ budget: vfs.tmpfsBudget });
    const t2 = new TmpfsDriver({ budget: vfs.tmpfsBudget });
    await vfs.mount({ at: "/", driver: t1 });
    await vfs.mount({ at: "/other", driver: t2, createMountPoint: true });
    const r1 = await vfs.openRoot("/");
    const r2 = await vfs.openRoot("/other");

    // Equal inode numbers on independent default tmpfs drivers must NOT share advisory locks
    const f1 = await r1.open("x", { access: "readwrite", create: true });
    const dummy = await r2.open("dummy", { access: "write", create: true });
    await dummy.close();
    const f2 = await r2.open("x", { access: "readwrite", create: true });
    expect(f1.inode).toBe(f2.inode);
    await f1.lock({ style: "flock", type: "exclusive" });
    await f2.lock({ style: "flock", type: "exclusive" });
    await f1.close();
    await f2.close();

    // Closing a descriptor waiting on flock cancels its waiter so it never acquires after release
    const holder = await r1.open("wait.txt", { access: "readwrite", create: true });
    const waiterFd = await r1.open("wait.txt", { access: "readwrite" });
    const fresh = await r1.open("wait.txt", { access: "readwrite" });
    await holder.lock({ style: "flock", type: "exclusive" });
    const waitPromise = waiterFd.lock({ style: "flock", type: "exclusive", wait: true });
    await waiterFd.close();
    await expectErrno(waitPromise, Errno.EBADF);
    await holder.lock({ style: "flock", type: "unlock" });
    await fresh.lock({ style: "flock", type: "exclusive" });
    await holder.close();
    await fresh.close();

    // Linux flock(2) upgrade/downgrade conversion semantics
    const lm = new VfsLockManager();
    const target = { fsId: "fs-1", ino: 1n };
    const h1 = { pid: 1, ofdId: 1n, fdId: 1n };
    const h2 = { pid: 2, ofdId: 2n, fdId: 2n };
    const h3 = { pid: 3, ofdId: 3n, fdId: 3n };
    await lm.lock(target, h1, { style: "flock", type: "shared" });
    await lm.lock(target, h2, { style: "flock", type: "shared" });
    // Failed nonblocking SH -> EX drops h1's prior SH lock
    await expectErrno(lm.lock(target, h1, { style: "flock", type: "exclusive" }), Errno.EAGAIN);
    await lm.lock(target, h2, { style: "flock", type: "unlock" });
    await lm.lock(target, h3, { style: "flock", type: "exclusive" });
    // Downgrade EX -> SH wakes compatible shared waiter immediately
    const shWait = lm.lock(target, h2, { style: "flock", type: "shared", wait: true });
    await lm.lock(target, h3, { style: "flock", type: "shared" });
    await shWait;
    await lm.lock(target, h2, { style: "flock", type: "unlock" });
    await lm.lock(target, h3, { style: "flock", type: "unlock" });

    // Live wait-for recomputation: after one of two shared blockers unlocks, no spurious EDEADLK
    const p1 = { pid: 10, ofdId: 10n, fdId: 10n };
    const p2 = { pid: 20, ofdId: 20n, fdId: 20n };
    const p3 = { pid: 30, ofdId: 30n, fdId: 30n };
    await lm.lock(target, p1, { style: "posix", type: "shared", start: 0n, length: 10n });
    await lm.lock(target, p2, { style: "posix", type: "shared", start: 0n, length: 10n });
    await lm.lock(target, p3, { style: "posix", type: "exclusive", start: 20n, length: 10n });
    const p3Wait = lm.lock(target, p3, {
      style: "posix",
      type: "exclusive",
      start: 0n,
      length: 10n,
      wait: true,
    });
    // p1 unlocks [0..10); p3 is now blocked ONLY by p2, so p1 waiting on p3's [20..30) is NOT a cycle!
    await lm.lock(target, p1, { style: "posix", type: "unlock", start: 0n, length: 10n });
    const p1Ac = new AbortController();
    const p1Wait = lm.lock(target, p1, {
      style: "posix",
      type: "exclusive",
      start: 20n,
      length: 10n,
      wait: true,
      signal: p1Ac.signal,
    });
    p1Ac.abort();
    await expectErrno(p1Wait, Errno.EINTR);
    await lm.lock(target, p2, { style: "posix", type: "unlock", start: 0n, length: 10n });
    await p3Wait;

    await r1.close();
    await r2.close();
  });

  test("regression #7/#8/#9/#10: watch ordering/bind/exchange/expiry, key-ordered readdir, tmpfs bounds", async () => {
    const vfs = new VfsEngine();
    await mountDefaultEphemeral(vfs);
    const root = await vfs.openRoot("/");
    await root.mkdir("dir/sub", { recursive: true });

    // Watch on bind mount receives creates performed through the source mount
    const subCap = await vfs.openRoot("/dir");
    const bind = await vfs.bindMount(subCap, "/bind-watch", {
      readOnly: false,
      createMountPoint: true,
    });
    const bindCap = await vfs.openRoot("/bind-watch");
    const bindIter = bindCap.watch({ recursive: true })[Symbol.asyncIterator]();
    // Overlapping next() calls must both settle in FIFO order without stranding the first caller!
    const next1 = bindIter.next();
    const next2 = bindIter.next();
    const bf = await root.open("dir/via-source.txt", { access: "write", create: true });
    await bf.close();
    const bf2 = await root.open("dir/via-source-2.txt", { access: "write", create: true });
    await bf2.close();
    const [bRes1, bRes2] = await Promise.all([next1, next2]);
    expect(bRes1.done).toBe(false);
    expect(bRes2.done).toBe(false);
    if (bRes1.value?.kind === "changes" && bRes2.value?.kind === "changes") {
      expect(bRes1.value.mutation < bRes2.value.mutation).toBe(true);
      expect(dec.decode(bRes1.value.changes[0]!.path)).toBe("via-source.txt");
      expect(dec.decode(bRes2.value.changes[0]!.path)).toBe("via-source-2.txt");
    }

    // Rename exchange emits BOTH moves; same-inode rename emits NO move
    await root.rename("dir/via-source.txt", "dir/via-source-2.txt", { exchange: true });
    const exchBatch = (await bindIter.next()).value;
    expect(exchBatch?.kind).toBe("changes");
    if (exchBatch?.kind === "changes") {
      expect(exchBatch.changes.length).toBe(2);
    }

    // Entry-bound root watch expires with terminal gap when its directory moves!
    const entryWatched = await vfs.openRoot("/dir/sub", { binding: "entry" });
    const eIter = entryWatched.watch({ recursive: true })[Symbol.asyncIterator]();
    await root.rename("dir/sub", "dir/sub-moved");
    const gap = await eIter.next();
    expect(gap.done).toBe(false);
    expect(gap.value).toEqual({ kind: "gap", reason: "replaced" });
    const afterGap = await eIter.next();
    expect(afterGap.done).toBe(true);
    await entryWatched.close();

    // Closing root closes its watch cleanly
    await bindCap.close();
    expect((await bindIter.next()).done).toBe(true);
    await vfs.unmount(bind.id);
    await subCap.close();

    // Key-ordered directory paging does NOT repeat "b" when "a" is inserted between pages!
    await root.mkdir("paged");
    for (const name of ["b", "c"]) {
      const f = await root.open(`paged/${name}`, { access: "write", create: true });
      await f.close();
    }
    const dirIter = root.readdir("paged", { pageEntries: 1 })[Symbol.asyncIterator]();
    const p1 = await dirIter.next();
    expect(p1.done).toBe(false);
    if (!p1.done) expect(p1.value.map((e) => dec.decode(e.name))).toEqual(["b"]);
    const ins = await root.open("paged/a", { access: "write", create: true });
    await ins.close();
    const p2 = await dirIter.next();
    expect(p2.done).toBe(false);
    if (!p2.done) expect(p2.value.map((e) => dec.decode(e.name))).toEqual(["c"]);
    expect((await dirIter.next()).done).toBe(true);

    // Tmpfs arithmetic bounds + unlinked directory insert rejection + readFile maxBytes check
    const boundFd = await root.open("bounds.bin", { access: "readwrite", create: true });
    await expectErrno(boundFd.write(enc.encode("x"), { offset: MAX_FILE_SIZE + 1n }), Errno.EFBIG);
    await expectErrno(boundFd.truncate(MAX_FILE_SIZE + 1n), Errno.EFBIG);
    await boundFd.close();
    await expectErrno(root.readFile("bounds.bin", { maxBytes: -1 }), Errno.EINVAL);

    await root.mkdir("orphan-dir");
    const inodeDir = await vfs.openRoot("/orphan-dir", { binding: "inode" });
    await root.rmdir("orphan-dir");
    await expectErrno(inodeDir.open("leak.txt", { access: "write", create: true }), Errno.ENOENT);
    await inodeDir.close();

    await root.close();
  });

  test("regression R2 #1-#10: O_TRUNC revalidation, symlink CAS, bind covered/masked watch, PTY duplex, snapshot readdir, virtual generations", async () => {
    const vfs = new VfsEngine();
    await mountDefaultEphemeral(vfs);
    const root = await vfs.openRoot("/");

    // R2 #1: Entry-bound O_TRUNC queued behind rename must reject ESTALE without truncating file!
    await root.mkdir("e1");
    const ef = await root.open("e1/keep.txt", { access: "write", create: true });
    await ef.write(enc.encode("precious"));
    await ef.close();
    const eCap = await vfs.openRoot("/e1", { binding: "entry" });
    const [renRes, truncRes] = await Promise.allSettled([
      root.rename("e1", "e1-moved"),
      eCap.open("keep.txt", { access: "write", truncate: true }),
    ]);
    expect(renRes.status).toBe("fulfilled");
    expect(truncRes.status).toBe("rejected");
    if (truncRes.status === "rejected") {
      expect((truncRes.reason as VfsErrnoError).errno).toBe(Errno.ESTALE);
    }
    expect(dec.decode((await root.readFile("e1-moved/keep.txt")).bytes)).toBe("precious");
    // R2 #7: Expired entry-bound handle permanently refuses new watch() subscriptions!
    expect(() => eCap.watch()).toThrow(VfsErrnoError);
    await eCap.close();

    // R2 #2: stat("alias/file") EntryVersion works with conditional unlink through symlink,
    // and exchange rejects destination trailing slash on a regular file.
    await root.mkdir("realdir");
    const rf = await root.open("realdir/item.txt", { access: "write", create: true });
    await rf.write(enc.encode("hi"));
    await rf.close();
    await root.symlink("realdir", "aliasdir");
    const viaAlias = await root.stat("aliasdir/item.txt", { follow: false });
    expect(await root.unlink("aliasdir/item.txt", { ifVersion: viaAlias.version })).toBe(true);
    const regFile = await root.open("plain.txt", { access: "write", create: true });
    await regFile.close();
    await expectErrno(root.rename("realdir", "plain.txt/", { exchange: true }), Errno.ENOTDIR);

    // R2 #3 & #6: Covered directory protected through bind alias; bind watcher ignores nested mount!
    await root.mkdir("srcroot/masked", { recursive: true });
    const srcCap = await vfs.openRoot("/srcroot");
    const bindInfo = await vfs.bindMount(srcCap, "/bindview", {
      readOnly: false,
      createMountPoint: true,
    });
    const nestedDriver = new TmpfsDriver({ budget: vfs.tmpfsBudget });
    const nestedMnt = await vfs.mount({ at: "/bindview/masked", driver: nestedDriver });
    // Renaming covered dir through source view must fail with EBUSY!
    await expectErrno(srcCap.rename("masked", "masked-moved"), Errno.EBUSY);
    // Watch on /bindview must NOT receive creates inside source's masked dir!
    const bindCap = await vfs.openRoot("/bindview");
    const bwIter = bindCap.watch({ recursive: true })[Symbol.asyncIterator]();
    const hidden = await srcCap.open("masked/hidden.txt", { access: "write", create: true });
    await hidden.close();
    const visible = await srcCap.open("visible.txt", { access: "write", create: true });
    await visible.close();
    const firstVisible = await bwIter.next();
    expect(firstVisible.done).toBe(false);
    if (!firstVisible.done && firstVisible.value.kind === "changes") {
      expect(dec.decode(firstVisible.value.changes[0]!.path)).toBe("visible.txt");
    }
    await vfs.unmount(nestedMnt.id);
    await bindCap.close();
    // R2 #7: Detaching mount with active watcher releases driver cleanly!
    const detachDrv = new TmpfsDriver({ budget: vfs.tmpfsBudget });
    let driverReleased = false;
    const origRelease = detachDrv.release.bind(detachDrv);
    detachDrv.release = async () => {
      driverReleased = true;
      await origRelease();
    };
    const dm = await vfs.mount({ at: "/detachme", driver: detachDrv, createMountPoint: true });
    const dmCap = await vfs.openRoot("/detachme");
    const dmWatch = dmCap.watch({ recursive: true })[Symbol.asyncIterator]();
    await vfs.unmount(dm.id, { detach: true });
    expect((await dmWatch.next()).value).toEqual({ kind: "gap", reason: "reopened" });
    await dmCap.close();
    expect(driverReleased).toBe(true);
    await vfs.unmount(bindInfo.id);
    await srcCap.close();

    // R2 #4: Parked PTY read does NOT block PTY write, and close settles parked read + mount!
    let resolveParkedRead!: (n: number) => void;
    let ptyClosed = false;
    const ptyWrites: Uint8Array[] = [];
    const duplexDev = new DevfsDriver({
      hooks: {
        listPts: () => [{ id: 1, uid: 1000, gid: 1000, generation: 1n }],
        openPtmx: async () => ({
          id: 1,
          read: () =>
            new Promise<number>((resolve) => {
              resolveParkedRead = resolve;
            }),
          write: async (b) => {
            ptyWrites.push(new Uint8Array(b));
            return b.byteLength;
          },
          close: async () => {
            ptyClosed = true;
            resolveParkedRead(0);
          },
        }),
      },
    });
    const dupDevMnt = await vfs.mount({
      at: "/duplexdev",
      driver: duplexDev,
      createMountPoint: true,
    });
    const ptyFd = await vfs.openPath("/duplexdev/ptmx", { access: "readwrite" });
    const parkedRead = ptyFd.read(new Uint8Array(16));
    expect(await ptyFd.write(enc.encode("ping"))).toBe(4);
    expect(ptyWrites.length).toBe(1);
    await ptyFd.close();
    expect(ptyClosed).toBe(true);
    expect(await parkedRead).toBe(0);
    await vfs.unmount(dupDevMnt.id);

    // R2 #5: Two independent tmpfs drivers with the SAME volumeId do NOT collide on locks!
    const dupVolA = new TmpfsDriver({ budget: vfs.tmpfsBudget, volumeId: "same-vol" });
    const dupVolB = new TmpfsDriver({ budget: vfs.tmpfsBudget, volumeId: "same-vol" });
    const mA = await vfs.mount({ at: "/volA", driver: dupVolA, createMountPoint: true });
    const mB = await vfs.mount({ at: "/volB", driver: dupVolB, createMountPoint: true });
    const fa = await vfs.openPath("/volA/f", { access: "readwrite", create: true });
    const fb = await vfs.openPath("/volB/f", { access: "readwrite", create: true });
    expect(fa.inode).toBe(fb.inode);
    await fa.lock({ style: "flock", type: "exclusive" });
    await fb.lock({ style: "flock", type: "exclusive" });
    await fa.close();
    await fb.close();
    await vfs.unmount(mA.id);
    await vfs.unmount(mB.id);

    // R2 #8: Retained directory snapshot ignores rename a->c & concurrent first next() serializes!
    await root.mkdir("snapdir");
    for (const name of ["a", "b"]) {
      const f = await root.open(`snapdir/${name}`, { access: "write", create: true });
      await f.close();
    }
    const snapIter = root.readdir("snapdir", { pageEntries: 1 })[Symbol.asyncIterator]();
    const s1 = await snapIter.next();
    expect(!s1.done && s1.value.map((e) => dec.decode(e.name))).toEqual(["a"]);
    await root.rename("snapdir/a", "snapdir/c");
    await root.unlink("snapdir/b");
    const s2 = await snapIter.next();
    expect(!s2.done && s2.value.map((e) => dec.decode(e.name))).toEqual(["b"]);
    expect((await snapIter.next()).done).toBe(true);

    // Concurrent first next() calls return distinct pages and release mount cleanly
    const concIter = root.readdir("snapdir", { pageEntries: 1 })[Symbol.asyncIterator]();
    const [c1, c2] = await Promise.all([concIter.next(), concIter.next()]);
    expect(c1.done).toBe(false);
    expect(c2.done).toBe(true);

    // R2 #10: Opening /proc/self/exe with write+truncate fails WITHOUT emptying the file,
    // PID reuse invalidates old cmdline FD, and devfs readdir clones name bytes!
    const exeF = await root.open("bin.wasm", { access: "write", create: true, mode: 0o755 });
    await exeF.write(enc.encode("KEEP-ME"));
    await exeF.close();
    let procGen = 1n;
    let procCmd = enc.encode("first-proc\0");
    const procDriver = new ProcfsDriver({
      listPids: () => [99],
      getProcess: (pid) =>
        pid === 99
          ? {
              pid: 99,
              ppid: 1,
              uid: 0,
              gid: 0,
              alive: true,
              generation: procGen,
              comm: "p",
              cmdline: procCmd,
              exePath: enc.encode("/bin.wasm"),
              fds: [],
            }
          : undefined,
    });
    const pm = await vfs.mount({ at: "/proc2", driver: procDriver, createMountPoint: true });
    const c99: CallerContext = { pid: 99, uid: 0, gid: 0, umask: 0o022 };
    await expectErrno(
      vfs.openPath("/proc2/self/exe", { access: "write", truncate: true }, c99),
      Errno.ENOENT,
    );
    expect(dec.decode((await root.readFile("bin.wasm")).bytes)).toBe("KEEP-ME");
    const cmdFd = await vfs.openPath("/proc2/99/cmdline", { access: "read" }, c99);
    procGen = 2n;
    procCmd = enc.encode("second-proc\0");
    await expectErrno(cmdFd.read(new Uint8Array(32)), Errno.ENOENT);
    await cmdFd.close();
    await vfs.unmount(pm.id);

    // Mutating returned devfs readdir name bytes does NOT corrupt device lookup
    const dm2 = await vfs.mount({ at: "/dev2", driver: new DevfsDriver(), createMountPoint: true });
    const d2Cap = await vfs.openRoot("/dev2");
    for await (const page of d2Cap.readdir("/")) {
      for (const entry of page) entry.name.fill(0x58);
    }
    expect((await d2Cap.stat("null")).kind).toBe("device");
    await d2Cap.close();
    await vfs.unmount(dm2.id);

    // R3 #1: Parked PTY read settling during ptyHandle.close() must NOT release mount early!
    let ptyReleaseGuard = false;
    let finishClose!: () => void;
    let driverReleasedEarly = false;
    let parkedResolve2!: (n: number) => void;
    const shutdownDev = new DevfsDriver({
      hooks: {
        openPtmx: async () => ({
          id: 2,
          read: () =>
            new Promise<number>((resolve) => {
              parkedResolve2 = resolve;
            }),
          write: async (b) => b.byteLength,
          close: async () => {
            parkedResolve2(0); // settle parked read BEFORE close finishes!
            await new Promise<void>((resolve) => {
              finishClose = resolve;
            });
            ptyReleaseGuard = true;
          },
        }),
      },
    });
    const origShutdownRel = shutdownDev.release.bind(shutdownDev);
    shutdownDev.release = async () => {
      if (!ptyReleaseGuard) driverReleasedEarly = true;
      await origShutdownRel();
    };
    const sdMnt = await vfs.mount({ at: "/sddev", driver: shutdownDev, createMountPoint: true });
    const sdFd = await vfs.openPath("/sddev/ptmx", { access: "readwrite" });
    const sdRead = sdFd.read(new Uint8Array(8));
    await vfs.unmount(sdMnt.id, { detach: true });
    const sdClose = sdFd.close();
    await sdRead;
    expect(driverReleasedEarly).toBe(false);
    finishClose();
    await sdClose;
    expect(ptyReleaseGuard).toBe(true);
    expect(driverReleasedEarly).toBe(false);

    // R3 #2: Bind watcher does NOT receive metadata changes on a covered directory itself!
    await root.mkdir("mview/covered", { recursive: true });
    const mvSrc = await vfs.openRoot("/mview");
    const mvBind = await vfs.bindMount(mvSrc, "/mvbind", {
      readOnly: false,
      createMountPoint: true,
    });
    const mvNested = await vfs.mount({
      at: "/mvbind/covered",
      driver: new TmpfsDriver({ budget: vfs.tmpfsBudget }),
    });
    const mvBindCap = await vfs.openRoot("/mvbind");
    const mvIter = mvBindCap.watch({ recursive: true })[Symbol.asyncIterator]();
    await mvSrc.chmod("covered", 0o700); // hidden by mvNested -> must NOT appear on mvBindCap!
    const visFile = await mvSrc.open("seen.txt", { access: "write", create: true });
    await visFile.close();
    const mvFirst = await mvIter.next();
    expect(mvFirst.done).toBe(false);
    if (!mvFirst.done && mvFirst.value.kind === "changes") {
      expect(dec.decode(mvFirst.value.changes[0]!.path)).toBe("seen.txt");
    }
    await vfs.unmount(mvNested.id);
    await mvBindCap.close();
    await vfs.unmount(mvBind.id);
    await mvSrc.close();

    // R3 #3: 32 cursors over a shared tmpfs directory reuse one CoW snapshot within budget!
    await root.mkdir("shared-snap");
    for (let i = 0; i < 64; i++) {
      const f = await root.open(`shared-snap/f-${String(i).padStart(3, "0")}`, {
        access: "write",
        create: true,
      });
      await f.close();
    }
    const usedBeforeCursors = vfs.tmpfsBudget.used;
    const iters = Array.from({ length: 32 }, () =>
      root.readdir("shared-snap", { pageEntries: 1 })[Symbol.asyncIterator](),
    );
    for (const it of iters) {
      const first = await it.next();
      expect(first.done).toBe(false);
    }
    // Single shared snapshot charged ONCE (64 * (32 + 5) = 2368 B), NOT 32x!
    expect(vfs.tmpfsBudget.used - usedBeforeCursors).toBe(64 * (32 + 5));
    for (const it of iters) await it.return?.();
    expect(vfs.tmpfsBudget.used).toBe(usedBeforeCursors);

    // R3 #4: readFile captures contentVersion and metadataVersion from the same revision!
    const raceDriver = new TmpfsDriver({ budget: vfs.tmpfsBudget });
    const raceMnt = await vfs.mount({ at: "/vrace", driver: raceDriver, createMountPoint: true });
    const raceRoot = await vfs.openRoot("/vrace");
    const initFd = await raceRoot.open("f.txt", { access: "write", create: true, truncate: true });
    await initFd.write(enc.encode("before"));
    await initFd.close();
    const origCap = raceDriver.captureRevision.bind(raceDriver);
    let injected = false;
    raceDriver.captureRevision = async (ctx, ino) => {
      if (!injected) {
        injected = true;
        const wfd = await raceRoot.open("f.txt", { access: "write", truncate: true });
        await wfd.write(enc.encode("after-write"));
        await wfd.close();
      }
      return origCap(ctx, ino);
    };
    const racedRead = await raceRoot.readFile("f.txt");
    const afterStat = await raceRoot.stat("f.txt");
    expect(dec.decode(racedRead.bytes)).toBe("after-write");
    expect(racedRead.version.content).toBe(afterStat.version.content);
    expect(racedRead.version.metadata).toBe(afterStat.version.metadata);
    await raceRoot.chmod("f.txt", 0o600, { ifVersion: racedRead.version });
    await raceRoot.close();
    await vfs.unmount(raceMnt.id);

    // R3 #5: Procfs/devfs reject missing generation and bound idle generation cache!
    const badProc = new ProcfsDriver({
      listPids: () => [5],
      getProcess: () =>
        ({
          pid: 5,
          ppid: 1,
          uid: 0,
          gid: 0,
          alive: true,
          comm: "bad",
          cmdline: new Uint8Array(0),
          exePath: new Uint8Array(0),
          fds: [],
        }) as unknown as ProcfsProcessSnapshot,
    });
    const bpMnt = await vfs.mount({ at: "/badproc", driver: badProc, createMountPoint: true });
    await expectErrno(vfs.statPath("/badproc/5"), Errno.EINVAL);
    await vfs.unmount(bpMnt.id);

    let ptsGen = 1n;
    let releasePausedPts!: () => void;
    const manyPts: { id: number; generation: bigint; uid: number; gid: number; mode: number }[] =
      Array.from({ length: 260 }, (_, idx) => ({
        id: idx,
        generation: idx === 0 ? ptsGen : 10n + BigInt(idx),
        uid: 0,
        gid: 0,
        mode: 0o620,
      }));
    const boundedDev = new DevfsDriver({
      hooks: {
        listPts: () =>
          manyPts.map((item) => (item.id === 0 ? { ...item, generation: ptsGen } : item)),
        statPts: (id) => {
          const item = manyPts[id];
          if (!item) return undefined;
          return id === 0 ? { ...item, generation: ptsGen } : item;
        },
        openPts: async (_ctx, id) => {
          if (id === 1) {
            await new Promise<void>((resolve) => {
              releasePausedPts = resolve;
            });
          }
          return {
            id,
            read: async () => 0,
            write: async (b) => b.byteLength,
            close: async () => {},
          };
        },
      },
    });
    const bdMnt = await vfs.mount({ at: "/bdev", driver: boundedDev, createMountPoint: true });
    // 260 live PTYs: listing and lookup return identical stable inodes without eviction.
    const ptsRoot = await vfs.openRoot("/bdev");
    let listedPts1Ino: bigint | undefined;
    for await (const page of ptsRoot.readdir("pts", { pageEntries: 32 })) {
      const hit = page.find((entry) => dec.decode(entry.name) === "1");
      if (hit) listedPts1Ino = hit.ino;
    }
    const lookedUpPts1 = await vfs.statPath("/bdev/pts/1");
    expect(listedPts1Ino).toBe(lookedUpPts1.ino);

    // Pause openPts(1) while statting 259 other live PTS IDs -> returned FD stat() succeeds!
    const pausedOpen = vfs.openPath("/bdev/pts/1", { access: "readwrite" });
    for (let i = 2; i < 260; i++) {
      await vfs.statPath(`/bdev/pts/${i}`);
    }
    releasePausedPts();
    const pausedPtsFd = await pausedOpen;
    expect((await pausedPtsFd.stat()).ino).toBe(lookedUpPts1.ino);
    await pausedPtsFd.close();

    // 320 rapid generations stay collision-free with zero table growth
    for (let i = 0; i < 320; i++) {
      ptsGen = BigInt(i + 1);
      await vfs.statPath("/bdev/pts/0");
    }
    const latestPts = await vfs.statPath("/bdev/pts/0");
    expect(latestPts.kind).toBe("device");
    await ptsRoot.close();
    await vfs.unmount(bdMnt.id);

    // 260 live processes in /proc: listing returns exact inodes resolvable via immediate getattr!
    const manyProc = new ProcfsDriver({
      listPids: () => Array.from({ length: 260 }, (_, idx) => idx + 1),
      getProcess: (pid) =>
        pid >= 1 && pid <= 260
          ? {
              pid,
              ppid: 1,
              uid: 0,
              gid: 0,
              alive: true,
              generation: BigInt(pid),
              comm: `p${pid}`,
              cmdline: enc.encode(`p${pid}`),
              exePath: enc.encode("/bin/p"),
              fds: [],
            }
          : undefined,
    });
    const mpMnt = await vfs.mount({ at: "/manyproc", driver: manyProc, createMountPoint: true });
    const mpRoot = await vfs.openRoot("/manyproc");
    let listedPid1Ino: bigint | undefined;
    for await (const page of mpRoot.readdir(".", { pageEntries: 32 })) {
      const hit = page.find((entry) => dec.decode(entry.name) === "1");
      if (hit) {
        listedPid1Ino = hit.ino;
        break;
      }
    }
    expect(listedPid1Ino).toBeDefined();
    const pid1Attr = await manyProc.getattr(
      { pid: 1, uid: 0, gid: 0, groups: [], umask: 0o022 },
      listedPid1Ino!,
    );
    expect(pid1Attr.ino).toBe(listedPid1Ino!);
    await mpRoot.close();
    await vfs.unmount(mpMnt.id);

    await root.close();
  });

  test("devfs /dev/urandom fills SharedArrayBuffer-backed views across chunk boundaries", async () => {
    const vfs = new VfsEngine();
    const tmp = new TmpfsDriver({ budget: new TmpfsBudget(1024 * 1024) });
    await vfs.mount({ at: "/", driver: tmp });
    await vfs.mount({ at: "/dev", driver: new DevfsDriver(), createMountPoint: true });
    const devRoot = await vfs.openRoot("/dev");
    const urandom = await devRoot.open("urandom", { access: "read" });
    try {
      const shared = new Uint8Array(new SharedArrayBuffer(70_000));
      const read = await urandom.read(shared, { offset: 0n });
      expect(read).toBe(70_000);
      expect(shared.some((byte) => byte !== 0)).toBe(true);
    } finally {
      await urandom.close();
      await devRoot.close();
    }
  });

  test("read-only O_CREAT on an existing directory fails with EISDIR", async () => {
    const vfs = new VfsEngine();
    const tmp = new TmpfsDriver({ budget: new TmpfsBudget(1024 * 1024) });
    await vfs.mount({ at: "/", driver: tmp });
    const root = await vfs.openRoot("/");
    try {
      await root.mkdir("dir");
      await expectErrno(root.open("dir", { access: "read", create: true }), Errno.EISDIR);
      await expectErrno(vfs.openPath("/dir", { access: "read", create: true }), Errno.EISDIR);
    } finally {
      await root.close();
    }
  });

  test("growOnly truncate enforces access, seals, and bounds before short-circuiting below EOF", async () => {
    const vfs = new VfsEngine();
    const tmp = new TmpfsDriver({ budget: new TmpfsBudget(1024 * 1024) });
    await vfs.mount({ at: "/", driver: tmp });
    const root = await vfs.openRoot("/");
    try {
      const rw = await root.open("data", { access: "readwrite", create: true, mode: 0o644 });
      await rw.write(enc.encode("abcdef"));
      const before = await rw.stat();
      // Writable OFD below EOF succeeds without shrinking or mutating content version.
      await rw.truncate(2n, { growOnly: true });
      expect(await rw.stat()).toEqual(before);
      // Read-only OFD rejects growOnly even below EOF.
      const ro = await root.open("data", { access: "read" });
      await expectErrno(ro.truncate(1n, { growOnly: true }), Errno.EINVAL);
      await ro.close();
      // Sealed inode rejects growOnly even below EOF.
      const sealed = await root.open("sealed", { access: "readwrite", create: true, mode: 0o644 });
      await sealed.write(enc.encode("abcdef"));
      tmp.sealInode(sealed.inode);
      await expectErrno(sealed.truncate(1n, { growOnly: true }), Errno.EPERM);
      await sealed.close();
      // Above EOF grows with zeroes; negative / oversized bounds still fail.
      await expectErrno(rw.truncate(-1n, { growOnly: true }), Errno.EINVAL);
      await rw.truncate(8n, { growOnly: true });
      expect(dec.decode((await root.readFile("data")).bytes)).toBe("abcdef\0\0");
      await rw.close();
    } finally {
      await root.close();
    }
  });
});
