import { expect, test } from "bun:test";
import { descriptorKernelFd } from "../core/descriptors.js";
import { RIGHTS_ALL, RIGHT_FD_READ, RIGHT_FD_SEEK, RIGHT_FD_TELL } from "../core/rights.js";
import { Wasi } from "../core/wasi.js";
import {
  createFilesystemDescriptorCodec,
  isFilesystemKernelFdToken,
} from "../proc/filesystem-codec.js";
import { ProcessABI } from "../proc/abi.js";
import { ExecutableRegistry } from "../proc/registry.js";
import { ProcessSupervisor } from "../proc/supervisor.js";
import {
  FD_RIGHT_IOCTL,
  FD_RIGHT_LOCK,
  FD_RIGHT_POLL,
  FD_RIGHT_READ,
  FD_RIGHT_SEEK,
  FD_RIGHT_SOCK,
  FD_RIGHT_STAT,
  FD_RIGHT_SYNC,
} from "../vfs/kernel/ofd.js";
import { SlotAccess } from "../vfs/kernel/slot-table.js";
import { VfsRuntimeClient, revokeVfsIdentity } from "../vfs/runtime-bridge.js";
import { FcntlFdCmd, WORD_PIN_DESC_ID } from "../vfs/transport/lane-layout.js";
import { guestFunction, guestModule } from "./fixtures/publication-wasm.js";
import { connectTestVfsIdentity, createTestVfsIdentity } from "./vfs-test-fs.js";

const EBADF = 8;
const ENOTCAPABLE = 76;
const utf8Encode = new TextEncoder();
const utf8Decode = new TextDecoder();
const descriptorGuestModule = guestModule("wasi_snapshot_preview1", [
  { name: "fd_read", parameters: ["i32", "i32", "i32", "i32"] },
  { name: "fd_write", parameters: ["i32", "i32", "i32", "i32"] },
  { name: "fd_seek", parameters: ["i32", "i64", "i32", "i32"] },
  { name: "fd_tell", parameters: ["i32", "i32"] },
  { name: "fd_filestat_set_size", parameters: ["i32", "i64"] },
  { name: "fd_fdstat_set_rights", parameters: ["i32", "i64", "i64"] },
  { name: "fd_close", parameters: ["i32"] },
]);

function withWasiHarness(run: (h: ReturnType<typeof createWasiHarness>) => void): void {
  const h = createWasiHarness();
  try {
    run(h);
  } finally {
    h.dispose();
  }
}

function createWasiHarness() {
  const identity = createTestVfsIdentity();
  const conn = connectTestVfsIdentity(identity);
  const fs = new VfsRuntimeClient(conn.client);
  const memory = new WebAssembly.Memory({ initial: 4 });
  const wasi = new Wasi({
    args: [],
    env: {},
    fs,
    preopens: { "/": "/" },
    namespaces: { env: { memory } },
    stdout() {},
    stderr() {},
    sleep() {},
  });
  const instance = new WebAssembly.Instance(
    descriptorGuestModule,
    wasi.imports(descriptorGuestModule),
  );
  wasi.start(instance);
  const extraClosers: (() => void)[] = [];
  const call = (name: string, ...args: (number | bigint)[]) =>
    guestFunction(instance, name)(...args);
  const openFile = (path: string, text: string): number => {
    fs.writeFile(path, utf8Encode.encode(text));
    const root = fs.preopen("/");
    const resolved = fs.resolve(root, path.slice(1), true);
    if (typeof resolved === "number" || resolved.node === undefined) {
      throw new Error(`resolve failed for ${path}: ${String(resolved)}`);
    }
    const handle = resolved.node;
    fs.retain(handle, { access: "readwrite" });
    return wasi.descriptors.open({ kind: "file", handle, append: false }, RIGHTS_ALL, 0n, () =>
      fs.release(handle),
    );
  };
  const readBytes = (
    fd: number,
    count: number,
  ): { readonly errno: number; readonly text: string } => {
    const view = new DataView(memory.buffer);
    view.setUint32(64, 512, true);
    view.setUint32(68, count, true);
    const errno = call("fd_read", fd, 64, 1, 128);
    const n = view.getUint32(128, true);
    return { errno, text: utf8Decode.decode(new Uint8Array(memory.buffer, 512, n)) };
  };
  const writeBytes = (
    fd: number,
    text: string,
  ): { readonly errno: number; readonly written: number } => {
    const bytes = utf8Encode.encode(text);
    new Uint8Array(memory.buffer, 1024, bytes.byteLength).set(bytes);
    const view = new DataView(memory.buffer);
    view.setUint32(192, 1024, true);
    view.setUint32(196, bytes.byteLength, true);
    const errno = call("fd_write", fd, 192, 1, 256);
    return { errno, written: view.getUint32(256, true) };
  };
  const dispose = () => {
    for (const close of extraClosers.splice(0).reverse()) close();
    try {
      wasi.descriptors.dispose();
    } finally {
      fs.dispose();
      conn.dispose();
    }
  };
  return {
    identity,
    fs,
    wasi,
    memory,
    call,
    openFile,
    readBytes,
    writeBytes,
    onDispose: (fn: () => void) => extraClosers.push(fn),
    dispose,
  };
}

test("I2: direct kernel close and reused slot descId mismatch immediately invalidate cached bindings without closing the new fd", () => {
  withWasiHarness((h) => {
    const fd1 = h.openFile("/first.txt", "hello");
    const kfd1 = descriptorKernelFd(h.wasi.descriptors.get(fd1)!);
    expect(kfd1).toBeDefined();
    expect(h.readBytes(fd1, 5)).toEqual({ errno: 0, text: "hello" });

    // Closing the kernel slot directly invalidates the cached guest binding immediately.
    h.fs.client.closeFdSync(kfd1!);
    expect(h.wasi.descriptors.get(fd1)).toBeUndefined();
    expect(h.wasi.descriptors.kind(fd1)).toBe(-EBADF);
    expect(h.readBytes(fd1, 5).errno).toBe(EBADF);

    // Reopen another file reusing the freed numeric kernel slot (new descId).
    const fd2 = h.openFile("/second.txt", "alpha");
    const kfd2 = descriptorKernelFd(h.wasi.descriptors.get(fd2)!)!;
    expect(kfd2).toBe(kfd1!);
    const oldDescId = h.fs.client.readSlot(kfd2)!.descId;

    // Replace kfd2 in the kernel directly with a third file (different descId at the same numeric fd).
    h.fs.writeFile("/third.txt", utf8Encode.encode("omega"));
    h.fs.client.closeFdSync(kfd2);
    const kfd3 = h.fs.client.openSync("/third.txt", { access: "readwrite" });
    h.onDispose(() => {
      try {
        h.fs.client.closeFdSync(kfd3);
      } catch {
        // Already closed on teardown.
      }
    });
    expect(kfd3).toBe(kfd2);
    expect(h.fs.client.readSlot(kfd3)!.descId).not.toBe(oldDescId);

    // Evicting stale fd2 detects descId mismatch, returns EBADF, and must NOT close kfd3.
    expect(h.wasi.descriptors.get(fd2)).toBeUndefined();
    expect(h.fs.client.readSlotStatus(kfd3)).not.toBe("closed");
    const buf = new Uint8Array(5);
    expect(h.fs.client.readvSync(kfd3, [buf], 0n)).toBe(5);
    expect(utf8Decode.decode(buf)).toBe("omega");
  });
});

test("I2: direct kernel ATTENUATE_RIGHTS and F_SETFD bump SLOT_GEN and sync live into DescriptorTable and WASI", () => {
  withWasiHarness((h) => {
    const fd = h.openFile("/rights.txt", "0123456789");
    const kfd = descriptorKernelFd(h.wasi.descriptors.get(fd)!)!;
    const beforeGen = h.fs.client.readSlot(kfd)!.generation;

    // Attenuate kernel rights directly to drop FD_RIGHT_WRITE.
    const readOnlyMask =
      FD_RIGHT_READ |
      FD_RIGHT_SEEK |
      FD_RIGHT_STAT |
      FD_RIGHT_SYNC |
      FD_RIGHT_LOCK |
      FD_RIGHT_IOCTL |
      FD_RIGHT_POLL |
      FD_RIGHT_SOCK;
    h.fs.client.fcntlFdSync(kfd, FcntlFdCmd.ATTENUATE_RIGHTS, readOnlyMask);
    expect(h.fs.client.readSlot(kfd)!.generation).toBeGreaterThan(beforeGen);

    // WASI immediately rejects write/truncate with ENOTCAPABLE while read still works.
    expect(h.writeBytes(fd, "x").errno).toBe(ENOTCAPABLE);
    expect(h.call("fd_filestat_set_size", fd, 2n)).toBe(ENOTCAPABLE);
    expect(h.readBytes(fd, 4)).toEqual({ errno: 0, text: "0123" });

    // Direct kernel F_SETFD toggles FD_CLOEXEC and reflects immediately in DescriptorTable.closeOnExec.
    h.fs.client.fcntlFdSync(kfd, FcntlFdCmd.F_SETFD, 1n);
    expect(h.wasi.descriptors.closeOnExec(fd)).toBe(true);
    h.fs.client.fcntlFdSync(kfd, FcntlFdCmd.F_SETFD, 0n);
    expect(h.wasi.descriptors.closeOnExec(fd)).toBe(false);

    // WASI fd_fdstat_set_rights preserves fd_tell (kernel FD_RIGHT_SEEK kept) while denying fd_seek.
    expect(h.call("fd_fdstat_set_rights", fd, RIGHT_FD_READ | RIGHT_FD_TELL, 0n)).toBe(0);
    const slotAfter = h.fs.client.readSlot(kfd)!;
    expect((slotAfter.access & SlotAccess.WRITE) === 0).toBe(true);
    expect((slotAfter.access & SlotAccess.READ) !== 0).toBe(true);
    expect((slotAfter.access & SlotAccess.SEEK) !== 0).toBe(true);
    expect(h.call("fd_tell", fd, 320)).toBe(0);
    expect(new DataView(h.memory.buffer).getBigUint64(320, true)).toBe(4n);
    expect(h.call("fd_seek", fd, 0n, 0, 320)).toBe(ENOTCAPABLE);
  });
});

test("DUP, DUP2, F_DUPFD_CLOEXEC, setCloexec, setRights, and codec export isolate per-binding kernel fds with zero leaks", () => {
  withWasiHarness((h) => {
    const fdA = h.openFile("/iso.txt", "abcdef");
    const kfdBase = descriptorKernelFd(h.wasi.descriptors.get(fdA)!)!;

    // Plain dup uses VfsOpcode.DUP (cloexec=false); dupFrom with cloexec=true uses F_DUPFD_CLOEXEC.
    const fdB = h.wasi.descriptors.dup(fdA);
    const fdC = h.wasi.descriptors.dupFrom(fdA, 10, true);
    expect(fdC).toBe(10);

    const kfdB = descriptorKernelFd(h.wasi.descriptors.get(fdB)!)!;
    const kfdC = descriptorKernelFd(h.wasi.descriptors.get(fdC)!)!;
    expect(new Set([kfdBase, kfdB, kfdC]).size).toBe(3);

    const snapBase = h.fs.client.readSlot(kfdBase)!;
    const snapB = h.fs.client.readSlot(kfdB)!;
    const snapC = h.fs.client.readSlot(kfdC)!;
    expect(snapB.descId).toBe(snapBase.descId);
    expect(snapC.descId).toBe(snapBase.descId);
    expect(snapBase.cloexec).toBe(false);
    expect(snapB.cloexec).toBe(false);
    expect(snapC.cloexec).toBe(true);

    // Attenuating fdB leaves fdA and fdC writable.
    expect(h.call("fd_fdstat_set_rights", fdB, RIGHT_FD_READ, 0n)).toBe(0);
    expect((h.fs.client.readSlot(kfdB)!.access & SlotAccess.WRITE) === 0).toBe(true);
    expect((h.fs.client.readSlot(kfdC)!.access & SlotAccess.WRITE) !== 0).toBe(true);
    expect(h.writeBytes(fdB, "z").errno).toBe(ENOTCAPABLE);
    expect(h.writeBytes(fdC, "XY")).toEqual({ errno: 0, written: 2 });

    // Mutating cloexec and rights on primary fdA forks a private kernel fd so sibling fdC stays writable and unaffected.
    expect(h.wasi.descriptors.setCloexec(fdA, true)).toBe(true);
    const kfdAForked = descriptorKernelFd(h.wasi.descriptors.get(fdA)!)!;
    expect(kfdAForked).not.toBe(kfdBase);
    expect(h.fs.client.readSlot(kfdAForked)!.cloexec).toBe(true);
    expect(h.fs.client.readSlot(kfdBase)!.cloexec).toBe(false);
    expect(h.call("fd_fdstat_set_rights", fdA, RIGHT_FD_READ | RIGHT_FD_SEEK, 0n)).toBe(0);
    expect(h.writeBytes(fdA, "!").errno).toBe(ENOTCAPABLE);
    expect(h.writeBytes(fdC, "ZW")).toEqual({ errno: 0, written: 2 });

    // Filesystem codec exports each binding's exact kernel fd (including forked/duped bindings).
    const codec = createFilesystemDescriptorCodec(h.fs);
    const tokA = codec.export(h.wasi.descriptors.get(fdA)!, 2);
    const tokC = codec.export(h.wasi.descriptors.get(fdC)!, 2);
    if (!isFilesystemKernelFdToken(tokA) || !isFilesystemKernelFdToken(tokC)) {
      throw new Error("expected filesystem kernel fd tokens");
    }
    expect(tokA.kernelFd).toBe(kfdAForked);
    expect(tokC.kernelFd).toBe(kfdC);

    // dupTo over an owned duplicate uses VfsOpcode.DUP2, reusing kfdB atomically with fdC's write rights and cloexec=false.
    const genBeforeDup2 = h.fs.client.readSlot(kfdB)!.generation;
    expect(h.wasi.descriptors.dupTo(fdC, fdB, false)).toBe(fdB);
    expect(descriptorKernelFd(h.wasi.descriptors.get(fdB)!)).toBe(kfdB);
    const snapBAfter = h.fs.client.readSlot(kfdB)!;
    expect(snapBAfter.generation).toBeGreaterThan(genBeforeDup2);
    expect(snapBAfter.cloexec).toBe(false);
    expect((snapBAfter.access & SlotAccess.WRITE) !== 0).toBe(true);
    expect(h.writeBytes(fdB, "!!")).toEqual({ errno: 0, written: 2 });

    // Closing all bindings closes every underlying kernel fd cleanly with zero leaks.
    expect(h.call("fd_close", fdA)).toBe(0);
    expect(h.fs.client.readSlotStatus(kfdAForked)).toBe("closed");
    expect(h.call("fd_close", fdB)).toBe(0);
    expect(h.fs.client.readSlotStatus(kfdB)).toBe("closed");
    expect(h.fs.client.readSlotStatus(kfdBase)).not.toBe("closed");
    expect(h.call("fd_close", fdC)).toBe(0);
    expect(h.fs.client.readSlotStatus(kfdC)).toBe("closed");
    expect(h.fs.client.readSlotStatus(kfdBase)).toBe("closed");
    expect(utf8Decode.decode(h.fs.client.readFileSync("/iso.txt").bytes)).toBe("XYZW!!");
  });
});

test("I1/I3: DescriptorTable pinSlot/unpinSlot publishes WORD_PIN_DESC_ID and revoked lanes do not spuriously evict bindings", () => {
  withWasiHarness((h) => {
    const fd = h.openFile("/pin.txt", "pinned");
    const kfd = descriptorKernelFd(h.wasi.descriptors.get(fd)!)!;
    const expectedDescId = h.fs.client.readSlot(kfd)!.descId;

    const pinned = h.wasi.descriptors.pinSlot(fd, SlotAccess.READ);
    expect(pinned?.descId).toBe(expectedDescId);
    expect(Atomics.load(h.fs.client.pinCtrl, WORD_PIN_DESC_ID)).toBe(expectedDescId);
    h.wasi.descriptors.unpinSlot();
    expect(Atomics.load(h.fs.client.pinCtrl, WORD_PIN_DESC_ID)).toBe(0);

    // Revoking the lane must NOT cause DescriptorTable.get or dispose to treat the binding as closed or throw.
    revokeVfsIdentity(h.identity);
    expect(h.wasi.descriptors.get(fd)).toBeDefined();
    expect(() => h.wasi.descriptors.dispose()).not.toThrow();
  });
});

test("ProcessABI dup, fd_dup, and fd_cloexec mirror directly into the kernel slot table", () => {
  withWasiHarness((h) => {
    const fd = h.openFile("/abi.txt", "process-abi");
    const supervisor = new ProcessSupervisor({
      registry: new ExecutableRegistry(),
      launch() {
        throw new Error("not launched by descriptor-cache test");
      },
    });
    const pid = supervisor.createRoot({ descriptors: h.wasi.descriptors });
    const row = supervisor.get(pid)!;
    const abi = new ProcessABI({
      processIdentity: row.processIdentity,
      pid,
      service: supervisor,
      signals: row,
      descriptors: h.wasi.descriptors,
      fs: h.fs,
      memory: () => h.memory,
    });

    // dup -> kernel DUP, cloexec=false.
    const duped = abi.imports.dup!(fd);
    expect(duped).toBeGreaterThan(fd);
    const kfdDup = descriptorKernelFd(h.wasi.descriptors.get(duped)!)!;
    expect(h.fs.client.readSlot(kfdDup)!.cloexec).toBe(false);

    // fd_dup with F_DUPFD_CLOEXEC (flags=1) at min=20 -> kernel F_DUPFD_CLOEXEC, cloexec=true.
    const cloexecFd = abi.imports.fd_dup!(fd, 20, 1);
    expect(cloexecFd).toBe(20);
    const kfdClo = descriptorKernelFd(h.wasi.descriptors.get(cloexecFd)!)!;
    expect(h.fs.client.readSlot(kfdClo)!.cloexec).toBe(true);
    expect(abi.imports.fd_cloexec!(cloexecFd, 2)).toBe(1);

    // fd_cloexec clear/set updates kernel slot table immediately.
    expect(abi.imports.fd_cloexec!(cloexecFd, 0)).toBe(0);
    expect(h.fs.client.readSlot(kfdClo)!.cloexec).toBe(false);
    expect(abi.imports.fd_cloexec!(cloexecFd, 1)).toBe(0);
    expect(h.fs.client.readSlot(kfdClo)!.cloexec).toBe(true);

    // fd_dup exact (DUP_EXACT=2) onto cloexecFd replaces kfdClo via DUP2 with cloexec=false.
    expect(abi.imports.fd_dup!(duped, cloexecFd, 2)).toBe(cloexecFd);
    expect(descriptorKernelFd(h.wasi.descriptors.get(cloexecFd)!)).toBe(kfdClo);
    expect(h.fs.client.readSlot(kfdClo)!.cloexec).toBe(false);
    expect(abi.imports.fd_cloexec!(cloexecFd, 2)).toBe(0);
  });
});
