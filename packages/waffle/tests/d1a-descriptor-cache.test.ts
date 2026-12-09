import { expect, test } from "bun:test";
import { descriptorKernelFd } from "../core/descriptors.js";
import {
  RIGHTS_ALL,
  RIGHT_FD_READ,
  RIGHT_FD_READDIR,
  RIGHT_FD_SEEK,
  RIGHT_FD_SYNC,
  RIGHT_FD_TELL,
  RIGHT_FD_WRITE,
  RIGHT_PATH_FILESTAT_GET,
  RIGHT_POLL_FD_READWRITE,
} from "../core/rights.js";
import { Wasi } from "../core/wasi.js";
import {
  createFilesystemDescriptorCodec,
  isFilesystemKernelFdToken,
  type FilesystemKernelFdToken,
} from "../proc/filesystem-codec.js";
import { ProcessABI } from "../proc/abi.js";
import { ExecutableRegistry } from "../proc/registry.js";
import { ProcessSupervisor } from "../proc/supervisor.js";
import {
  WorkerProcessClient,
  createWorkerProcessTransport,
  installWorkerBindings,
} from "../proc/worker-client.js";
import { ThreadService } from "../thread/service.js";
import { Errno, VfsErrnoError } from "../vfs/errno.js";
import {
  FD_RIGHT_IOCTL,
  FD_RIGHT_LOCK,
  FD_RIGHT_POLL,
  FD_RIGHT_READ,
  FD_RIGHT_SEEK,
  FD_RIGHT_SET_FLAGS,
  FD_RIGHT_SOCK,
  FD_RIGHT_SOCK_SHUTDOWN,
  FD_RIGHT_STAT,
  FD_RIGHT_SYNC,
  FD_RIGHT_WRITE,
} from "../vfs/kernel/ofd.js";
import { SlotAccess } from "../vfs/kernel/slot-table.js";
import { VfsRuntimeClient, revokeVfsIdentity } from "../vfs/runtime-bridge.js";
import { WORD_PIN_DESC_ID } from "../vfs/transport/lane-layout.js";
import type { VfsGuestClient } from "../vfs/transport/guest-client.js";
import { WASI_GRANT_ALL, wasiBaseWithin } from "../vfs/kernel/grant.js";
import { describeSlot, narrowSlotGrant } from "../vfs/transport/slot-description.js";
import { guestFunction, guestModule } from "./fixtures/publication-wasm.js";
import {
  connectTestVfsIdentity,
  createTestVfsIdentity,
  stageTestVfsSuccessor,
} from "./vfs-test-fs.js";

const EBADF = 8;
const ENOTCAPABLE = 76;
const utf8Encode = new TextEncoder();
const utf8Decode = new TextDecoder();

/** Narrow slot `kfd` through the kernel so only `keep` kernel rights remain. */
function narrowKernelRights(client: VfsGuestClient, kfd: number, keep: bigint): void {
  narrowSlotGrant(client, kfd, wasiBaseWithin(keep, false), WASI_GRANT_ALL, 0, {
    kernelRights: true,
  });
}

const ALL_KERNEL_RIGHTS =
  FD_RIGHT_READ |
  FD_RIGHT_WRITE |
  FD_RIGHT_SEEK |
  FD_RIGHT_STAT |
  FD_RIGHT_SYNC |
  FD_RIGHT_LOCK |
  FD_RIGHT_IOCTL |
  FD_RIGHT_POLL |
  FD_RIGHT_SOCK |
  FD_RIGHT_SOCK_SHUTDOWN |
  FD_RIGHT_SET_FLAGS;

const descriptorGuestModule = guestModule("wasi_snapshot_preview1", [
  { name: "fd_read", parameters: ["i32", "i32", "i32", "i32"] },
  { name: "fd_write", parameters: ["i32", "i32", "i32", "i32"] },
  { name: "fd_seek", parameters: ["i32", "i64", "i32", "i32"] },
  { name: "fd_tell", parameters: ["i32", "i32"] },
  { name: "fd_sync", parameters: ["i32"] },
  { name: "fd_datasync", parameters: ["i32"] },
  { name: "fd_filestat_get", parameters: ["i32", "i32"] },
  { name: "fd_filestat_set_size", parameters: ["i32", "i64"] },
  { name: "fd_fdstat_set_rights", parameters: ["i32", "i64", "i64"] },
  { name: "fd_readdir", parameters: ["i32", "i32", "i32", "i64", "i32"] },
  { name: "path_filestat_get", parameters: ["i32", "i32", "i32", "i32", "i32"] },
  { name: "poll_oneoff", parameters: ["i32", "i32", "i32", "i32"] },
  { name: "fd_close", parameters: ["i32"] },
]);

const watchOpenModule = guestModule("runtime_fs", [
  { name: "watch_open", parameters: ["i32", "i32", "i32"] },
]);
function withWasiHarness(run: (h: ReturnType<typeof createWasiHarness>) => void): void {
  const h = createWasiHarness();
  try {
    run(h);
  } finally {
    h.dispose();
  }
}

async function withAsyncWasiHarness(
  run: (h: ReturnType<typeof createWasiHarness>) => Promise<void>,
): Promise<void> {
  const h = createWasiHarness();
  try {
    await run(h);
  } finally {
    h.dispose();
  }
}

function createWasiHarness(existing?: {
  readonly fs: VfsRuntimeClient;
  readonly disposeConn?: () => void;
}) {
  const ownedIdentity = existing ? undefined : createTestVfsIdentity();
  const ownedConn = ownedIdentity ? connectTestVfsIdentity(ownedIdentity) : undefined;
  const fs = existing ? existing.fs : new VfsRuntimeClient(ownedConn!.client);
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
  const openFile = (path: string, text: string, inheriting = 0n): number => {
    fs.writeFile(path, utf8Encode.encode(text));
    const root = fs.preopen("/");
    const resolved = fs.resolve(root, path.slice(1), true);
    if (typeof resolved === "number" || resolved.node === undefined) {
      throw new Error(`resolve failed for ${path}: ${String(resolved)}`);
    }
    const handle = resolved.node;
    fs.retain(handle, { access: "readwrite" });
    return wasi.descriptors.open(
      { kind: "file", handle, append: false },
      RIGHTS_ALL,
      inheriting,
      () => fs.release(handle),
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
  const pollFdRead = (fd: number): { readonly errno: number; readonly nbytes: bigint } => {
    const view = new DataView(memory.buffer);
    view.setBigUint64(2048, 0x99n, true);
    view.setUint8(2056, 1); // EVENTTYPE_FD_READ
    view.setUint32(2064, fd, true);
    expect(call("poll_oneoff", 2048, 2112, 1, 2200)).toBe(0);
    return {
      errno: view.getUint16(2120, true),
      nbytes: view.getBigUint64(2128, true),
    };
  };
  const dispose = () => {
    for (const close of extraClosers.splice(0).reverse()) close();
    try {
      wasi.descriptors.dispose();
    } finally {
      if (!existing) {
        fs.dispose();
        ownedConn!.dispose();
      } else {
        existing.disposeConn?.();
      }
    }
  };
  return {
    identity: ownedIdentity ?? fs.connection,
    fs,
    wasi,
    memory,
    call,
    openFile,
    readBytes,
    writeBytes,
    pollFdRead,
    onDispose: (fn: () => void) => extraClosers.push(fn),
    dispose,
  };
}

test("I2: kernel slotIncarnation guards close, DUP2, and pinSlot even when a sibling of the same OFD reuses the numeric slot", () => {
  withWasiHarness((h) => {
    const fd1 = h.openFile("/first.txt", "hello");
    const kfd1 = descriptorKernelFd(h.wasi.descriptors.get(fd1)!)!;
    const inc1 = h.fs.client.readSlot(kfd1)!.slotIncarnation;
    expect(inc1).toBeGreaterThan(0);
    expect(h.readBytes(fd1, 5)).toEqual({ errno: 0, text: "hello" });

    // Closing the kernel slot directly invalidates the cached guest binding and inheritable/root checks immediately.
    h.fs.client.closeFdSync(kfd1);
    expect(h.wasi.descriptors.inheritable()).not.toContain(fd1);
    expect(h.wasi.descriptors.get(fd1)).toBeUndefined();
    expect(h.wasi.descriptors.kind(fd1)).toBe(-EBADF);
    expect(h.readBytes(fd1, 5).errno).toBe(EBADF);

    // Reopen a file and create an unrelated peer dup on the SAME OFD (same descId!).
    const fd2 = h.openFile("/second.txt", "alpha");
    const kfd2 = descriptorKernelFd(h.wasi.descriptors.get(fd2)!)!;
    const snap2 = h.fs.client.readSlot(kfd2)!;
    const peerKfd = h.fs.client.dupSync(kfd2);
    h.onDispose(() => {
      try {
        h.fs.client.closeFdSync(peerKfd);
      } catch {
        // Already closed.
      }
    });

    // Replace numeric kfd2 in the kernel with peerKfd (SAME OFD descId, DIFFERENT slotIncarnation!).
    h.fs.client.closeFdSync(kfd2);
    const reusedKfd = h.fs.client.dup2Sync(peerKfd, kfd2);
    h.onDispose(() => {
      try {
        h.fs.client.closeFdSync(reusedKfd);
      } catch {
        // Already closed.
      }
    });
    expect(reusedKfd).toBe(kfd2);
    const snapReused = h.fs.client.readSlot(reusedKfd)!;
    expect(snapReused.descId).toBe(snap2.descId);
    expect(snapReused.slotIncarnation).not.toBe(snap2.slotIncarnation);

    // Kernel CLOSE guarded by the old incarnation rejects with EBADF without closing reusedKfd.
    expect(() => h.fs.client.closeFdSync(reusedKfd, snap2.slotIncarnation)).toThrow(VfsErrnoError);
    expect(h.fs.client.readSlot(reusedKfd)?.slotIncarnation).toBe(snapReused.slotIncarnation);

    // One numbering: dupTo onto fd2 replaces whatever slot the process holds at that number.
    const fdOther = h.openFile("/other.txt", "omega");
    expect(h.wasi.descriptors.dupTo(fdOther, fd2, false)).toBe(fd2);
    expect(descriptorKernelFd(h.wasi.descriptors.get(fd2)!)).toBe(fd2);
    expect(h.fs.client.readSlot(fd2)?.slotIncarnation).not.toBe(snapReused.slotIncarnation);
    expect(h.readBytes(fd2, 5)).toEqual({ errno: 0, text: "omega" });

    // Closing the root preopen directly in the kernel makes rootPreopen() evict and return undefined.
    const rootKfd = descriptorKernelFd(h.wasi.descriptors.rootPreopen()!)!;
    h.fs.client.closeFdSync(rootKfd);
    expect(h.wasi.descriptors.rootPreopen()).toBeUndefined();
  });
});

test("I2: per-binding handles keep surviving duplicates working after primary close, reuse, or direct kernel attenuation", () => {
  withWasiHarness((h) => {
    const fdA = h.openFile("/iso-io.txt", "abcdef");
    const kfdA = descriptorKernelFd(h.wasi.descriptors.get(fdA)!)!;

    // Plain dup (VfsOpcode.DUP, cloexec=false) and F_DUPFD_CLOEXEC (cloexec=true).
    const fdB = h.wasi.descriptors.dup(fdA);
    const fdC = h.wasi.descriptors.dupFrom(fdA, 10, true);
    expect(fdC).toBe(10);

    const kfdB = descriptorKernelFd(h.wasi.descriptors.get(fdB)!)!;
    const kfdC = descriptorKernelFd(h.wasi.descriptors.get(fdC)!)!;
    expect(new Set([kfdA, kfdB, kfdC]).size).toBe(3);

    const snapA = h.fs.client.readSlot(kfdA)!;
    const snapB = h.fs.client.readSlot(kfdB)!;
    const snapC = h.fs.client.readSlot(kfdC)!;
    expect(snapB.descId).toBe(snapA.descId);
    expect(snapC.descId).toBe(snapA.descId);
    expect(snapA.cloexec).toBe(false);
    expect(snapB.cloexec).toBe(false);
    expect(snapC.cloexec).toBe(true);

    // Direct kernel attenuation on primary fdA breaks fdA writes, while sibling fdC still writes through its own kernel fd.
    narrowKernelRights(h.fs.client, kfdA, ALL_KERNEL_RIGHTS & ~FD_RIGHT_WRITE);
    expect(h.writeBytes(fdA, "!").errno).toBe(ENOTCAPABLE);
    expect(h.writeBytes(fdC, "XY")).toEqual({ errno: 0, written: 2 });

    // Mutating cloexec on fdA updates kfdA directly without affecting fdB or fdC.
    expect(h.wasi.descriptors.setCloexec(fdA, true)).toBe(0);
    expect(h.fs.client.readSlot(kfdA)!.cloexec).toBe(true);
    expect(h.fs.client.readSlot(kfdB)!.cloexec).toBe(false);
    expect(h.fs.client.readSlot(kfdC)!.cloexec).toBe(true);

    // Closing primary fdA immediately closes kfdA, and reusing kfdA for a different file must not disturb surviving fdB/fdC!
    expect(h.call("fd_close", fdA)).toBe(0);
    expect(h.fs.client.readSlotStatus(kfdA)).toBe("closed");

    const fdUnrelated = h.openFile("/reused-slot.txt", "UNRELATED");
    expect(descriptorKernelFd(h.wasi.descriptors.get(fdUnrelated)!)).toBe(kfdA);
    expect(h.writeBytes(fdC, "ZW")).toEqual({ errno: 0, written: 2 });
    expect(h.readBytes(fdB, 2)).toEqual({ errno: 0, text: "ef" });
    expect(h.readBytes(fdUnrelated, 9)).toEqual({ errno: 0, text: "UNRELATED" });

    // Attenuate fdB, then dupTo(fdC, fdB) uses VfsOpcode.DUP2 to atomically reuse kfdB with fdC's write rights.
    expect(h.call("fd_fdstat_set_rights", fdB, RIGHT_FD_READ, 0n)).toBe(0);
    expect(h.writeBytes(fdB, "!").errno).toBe(ENOTCAPABLE);
    const genBeforeDup2 = h.fs.client.readSlot(kfdB)!.generation;
    expect(h.wasi.descriptors.dupTo(fdC, fdB, false)).toBe(fdB);
    expect(descriptorKernelFd(h.wasi.descriptors.get(fdB)!)).toBe(kfdB);
    const snapBAfter = h.fs.client.readSlot(kfdB)!;
    expect(snapBAfter.generation).toBeGreaterThan(genBeforeDup2);
    expect(snapBAfter.cloexec).toBe(false);
    expect(h.writeBytes(fdB, "!!")).toEqual({ errno: 0, written: 2 });

    // Closing remaining duplicates closes every kernel fd with zero leaks.
    expect(h.call("fd_close", fdB)).toBe(0);
    expect(h.fs.client.readSlotStatus(kfdB)).toBe("closed");
    expect(h.call("fd_close", fdC)).toBe(0);
    expect(h.fs.client.readSlotStatus(kfdC)).toBe("closed");
    expect(h.call("fd_close", fdUnrelated)).toBe(0);
    expect(h.fs.client.readSlotStatus(kfdA)).toBe("closed");
    expect(utf8Decode.decode(h.fs.client.readFileSync("/iso-io.txt").bytes)).toBe("XYZWef!!");
  });
});

test("I2: rights projection reconciles SYNC, POLL, STAT, SEEK, directory READ/watch_open, and initial attenuated snapshots", () => {
  withWasiHarness((h) => {
    const fd = h.openFile("/proj.txt", "0123456789");
    const kfd = descriptorKernelFd(h.wasi.descriptors.get(fd)!)!;

    // Clearing ONLY kernel FD_RIGHT_SYNC bumps SLOT_GEN, clears SlotAccess.SYNC, and blocks fd_sync/fd_datasync.
    const gen0 = h.fs.client.readSlot(kfd)!.generation;
    narrowKernelRights(h.fs.client, kfd, ALL_KERNEL_RIGHTS & ~FD_RIGHT_SYNC);
    const snapNoSync = h.fs.client.readSlot(kfd)!;
    expect(snapNoSync.generation).toBeGreaterThan(gen0);
    expect((snapNoSync.access & SlotAccess.SYNC) === 0).toBe(true);
    expect(h.call("fd_sync", fd)).toBe(ENOTCAPABLE);
    expect(h.call("fd_datasync", fd)).toBe(ENOTCAPABLE);
    expect(h.pollFdRead(fd)).toEqual({ errno: 0, nbytes: 10n });

    // Clearing ONLY kernel FD_RIGHT_POLL makes poll_oneoff return ENOTCAPABLE.
    const fdPoll = h.openFile("/poll-only.txt", "abcdef");
    const kfdPoll = descriptorKernelFd(h.wasi.descriptors.get(fdPoll)!)!;
    narrowKernelRights(h.fs.client, kfdPoll, ALL_KERNEL_RIGHTS & ~FD_RIGHT_POLL);
    expect((h.fs.client.readSlot(kfdPoll)!.access & SlotAccess.POLL) === 0).toBe(true);
    expect(h.pollFdRead(fdPoll).errno).toBe(ENOTCAPABLE);

    // Clearing kernel FD_RIGHT_STAT or FD_RIGHT_SEEK also removes RIGHT_POLL_FD_READWRITE (since fileReadableBytes uses both).
    const fdNoStat = h.openFile("/poll-nostat.txt", "abcdef");
    const kfdNoStat = descriptorKernelFd(h.wasi.descriptors.get(fdNoStat)!)!;
    narrowKernelRights(h.fs.client, kfdNoStat, ALL_KERNEL_RIGHTS & ~FD_RIGHT_STAT);
    expect(h.pollFdRead(fdNoStat).errno).toBe(ENOTCAPABLE);

    const fdNoSeek = h.openFile("/poll-noseek.txt", "abcdef");
    const kfdNoSeek = descriptorKernelFd(h.wasi.descriptors.get(fdNoSeek)!)!;
    narrowKernelRights(h.fs.client, kfdNoSeek, ALL_KERNEL_RIGHTS & ~FD_RIGHT_SEEK);
    expect(h.pollFdRead(fdNoSeek).errno).toBe(ENOTCAPABLE);

    // Retaining RIGHT_POLL_FD_READWRITE via fd_fdstat_set_rights while dropping RIGHT_FD_SEEK & RIGHT_FD_FILESTAT_GET
    // keeps poll_oneoff working while WASI denies fd_seek and fd_filestat_get.
    const fdRetainPoll = h.openFile("/poll-retain.txt", "hello!");
    expect(
      h.call("fd_fdstat_set_rights", fdRetainPoll, RIGHT_POLL_FD_READWRITE | RIGHT_FD_TELL, 0n),
    ).toBe(0);
    expect(h.pollFdRead(fdRetainPoll)).toEqual({ errno: 0, nbytes: 6n });
    expect(h.call("fd_seek", fdRetainPoll, 0n, 0, 320)).toBe(ENOTCAPABLE);
    expect(h.call("fd_filestat_get", fdRetainPoll, 320)).toBe(ENOTCAPABLE);

    // Directory: removing kernel FD_RIGHT_READ blocks both fd_readdir and runtime_fs.watch_open, while path_filestat_get works.
    const dirDup = h.wasi.descriptors.dup(3);
    const dirKfd = descriptorKernelFd(h.wasi.descriptors.get(dirDup)!)!;
    const watchInstance = new WebAssembly.Instance(
      watchOpenModule,
      h.wasi.imports(watchOpenModule),
    );
    const watchOpen = guestFunction(watchInstance, "watch_open");
    narrowKernelRights(h.fs.client, dirKfd, ALL_KERNEL_RIGHTS & ~FD_RIGHT_READ);
    expect(h.call("fd_readdir", dirDup, 512, 256, 0n, 128)).toBe(ENOTCAPABLE);
    expect(watchOpen(dirDup, 0, 128)).toBe(ENOTCAPABLE);
    const nameBytes = utf8Encode.encode("proj.txt");
    new Uint8Array(h.memory.buffer, 1024, nameBytes.byteLength).set(nameBytes);
    expect(h.call("path_filestat_get", dirDup, 0, 1024, nameBytes.byteLength, 1536)).toBe(0);
    expect(h.wasi.descriptors.get(dirDup)!.rightsBase & RIGHT_PATH_FILESTAT_GET).toBe(
      RIGHT_PATH_FILESTAT_GET,
    );
    expect(h.wasi.descriptors.get(dirDup)!.rightsBase & RIGHT_FD_READDIR).toBe(0n);

    // Initial snapshot reconciliation: a raw read-only kernel fd's kernel rights lack WRITE while
    // nothing narrowed its grant. Its grant is bounded at install, so binding it with RIGHTS_ALL
    // strips the write right at once.
    const rawKfd = h.fs.client.openSync("/proj.txt", { access: "read" });
    expect(describeSlot(h.fs.client, rawKfd, 0).grant.base & RIGHT_FD_WRITE).toBe(0n);
    const preAttenuatedHandle = h.fs.adoptKernelFd(rawKfd, "file");
    const preAttenuatedFd = h.wasi.descriptors.open(
      { kind: "file", handle: preAttenuatedHandle, append: false },
      RIGHTS_ALL,
      0n,
      () => h.fs.release(preAttenuatedHandle),
    );
    const initialRights = h.wasi.descriptors.get(preAttenuatedFd)!.rightsBase;
    expect(initialRights & RIGHT_FD_WRITE).toBe(0n);
    expect(initialRights & RIGHT_FD_READ).toBe(RIGHT_FD_READ);
    expect(initialRights & RIGHT_FD_SYNC).toBe(RIGHT_FD_SYNC);
    expect(h.writeBytes(preAttenuatedFd, "x").errno).toBe(ENOTCAPABLE);
    expect(h.readBytes(preAttenuatedFd, 4)).toEqual({ errno: 0, text: "0123" });
  });
});

test("spawn/exec exportBindings + installWorkerBindings preserve distinct per-slot kernel rights and shared OFD, and rollback preserves replaced owned slots", async () => {
  await withAsyncWasiHarness(async (parent) => {
    const fdRW = parent.openFile("/transfer.txt", "0123456789");
    const fdRO = parent.wasi.descriptors.dup(fdRW);
    expect(parent.call("fd_fdstat_set_rights", fdRO, RIGHT_FD_READ | RIGHT_FD_SEEK, 0n)).toBe(0);

    // Export in read-only-first order through production WorkerProcessClient.ownerRequest -> exportBindings.
    const parentTransport = createWorkerProcessTransport({
      pid: 1,
      job: 1,
      cwd: "/",
    });
    const parentClient = new WorkerProcessClient({
      transport: parentTransport,
      descriptors: parent.wasi.descriptors,
      codec: createFilesystemDescriptorCodec(parent.fs),
      postMessage() {},
    });
    const plan = parentClient.ownerRequest(1, {
      executable: "/bin/child",
      argv: ["child"],
      env: {},
      cwd: "/",
      job: -1,
      fds: [
        { child: 10, parent: fdRO },
        { child: 11, parent: fdRW },
      ],
    });
    const wireResources = plan.request.resources as {
      readonly kind: "vfs";
      readonly resource: "file" | "directory";
      readonly kernelFd: number;
    }[];
    expect(wireResources.length).toBe(2);
    expect(wireResources[0]!.kind).toBe("vfs");
    expect(wireResources[1]!.kind).toBe("vfs");
    expect(wireResources[0]!.kernelFd).not.toBe(wireResources[1]!.kernelFd);
    const exportedTokens: FilesystemKernelFdToken[] = wireResources.map((wire) => ({
      kind: "filesystem",
      resource: wire.resource,
      kernelFd: wire.kernelFd,
    }));
    expect(isFilesystemKernelFdToken(exportedTokens[0])).toBe(true);
    expect(isFilesystemKernelFdToken(exportedTokens[1])).toBe(true);

    // Clone both kernel slots into a real child context via stageTestVfsSuccessor.
    const { staged, connection: childConn } = await stageTestVfsSuccessor(
      parent.fs.connection,
      exportedTokens.map((t) => t.kernelFd),
    );
    staged.publish();
    const childFs = new VfsRuntimeClient(childConn.client);
    const child = createWasiHarness({
      fs: childFs,
      disposeConn: () => {
        childFs.dispose();
        childConn.dispose();
      },
    });
    try {
      const childCodec = createFilesystemDescriptorCodec(childFs);
      const childTransport = {
        ...createWorkerProcessTransport({ pid: 2, job: 1, cwd: "/" }),
        bindings: plan.request.bindings,
        resources: exportedTokens.map((token, idx) =>
          structuredClone({ ...token, kernelFd: staged.kernelFds[idx]! }),
        ),
      };

      // Install an owned duplicate at child fd 10 first, then trigger a transactional import rollback
      // (a second binding marked preopen on a regular file throws EINVAL).
      const preExisting = child.openFile("/keep-me.txt", "KEEP");
      const ownedDupAt10 = child.wasi.descriptors.dupTo(preExisting, 10, false);
      expect(ownedDupAt10).toBe(10);
      const kfdOwnedBeforeRollback = descriptorKernelFd(child.wasi.descriptors.get(10)!)!;

      const failingTransport = {
        ...childTransport,
        bindings: [
          childTransport.bindings[0]!,
          { ...childTransport.bindings[1]!, preopen: "/bad-file-preopen" },
        ],
      };
      expect(() =>
        installWorkerBindings(failingTransport, child.wasi.descriptors, childCodec),
      ).toThrow("preopen binding requires a directory");

      // Rollback must preserve ownedDupAt10's exact kernel slot intact and readable!
      expect(descriptorKernelFd(child.wasi.descriptors.get(10)!)).toBe(kfdOwnedBeforeRollback);
      expect(child.readBytes(10, 4)).toEqual({ errno: 0, text: "KEEP" });

      // Now stage fresh cloned fds for the succeeding import and commit.
      const { staged: staged2, connection: childConn2 } = await stageTestVfsSuccessor(
        parent.fs.connection,
        exportedTokens.map((t) => t.kernelFd),
      );
      staged2.publish();
      const childFs2 = new VfsRuntimeClient(childConn2.client);
      const child2 = createWasiHarness({
        fs: childFs2,
        disposeConn: () => {
          childFs2.dispose();
          childConn2.dispose();
        },
      });
      try {
        const pre2 = child2.openFile("/replace-me.txt", "OLD");
        expect(child2.wasi.descriptors.dupTo(pre2, 10, false)).toBe(10);
        const replacedKfd = descriptorKernelFd(child2.wasi.descriptors.get(10)!)!;
        expect(replacedKfd).toBe(10);
        const replacedDescId = childFs2.client.readSlot(replacedKfd)!.descId;
        const commitTransport = {
          ...createWorkerProcessTransport({ pid: 3, job: 1, cwd: "/" }),
          bindings: plan.request.bindings,
          resources: exportedTokens.map((token, idx) =>
            structuredClone({ ...token, kernelFd: staged2.kernelFds[idx]! }),
          ),
        };
        installWorkerBindings(
          commitTransport,
          child2.wasi.descriptors,
          createFilesystemDescriptorCodec(childFs2),
        );
        // The inherited description replaced the owned duplicate's slot at the same number.
        expect(childFs2.client.readSlot(replacedKfd)?.descId).not.toBe(replacedDescId);

        // Child fd 10 (read-only) denies writes; child fd 11 (read-write) writes and advances shared OFD cursor!
        const childKfd10 = descriptorKernelFd(child2.wasi.descriptors.get(10)!)!;
        const childKfd11 = descriptorKernelFd(child2.wasi.descriptors.get(11)!)!;
        expect(childKfd10).not.toBe(childKfd11);
        expect(childFs2.client.readSlot(childKfd10)!.descId).toBe(
          childFs2.client.readSlot(childKfd11)!.descId,
        );
        expect(child2.writeBytes(10, "X").errno).toBe(ENOTCAPABLE);
        expect(child2.writeBytes(11, "AB")).toEqual({ errno: 0, written: 2 });
        expect(child2.readBytes(10, 4)).toEqual({ errno: 0, text: "2345" });
      } finally {
        child2.dispose();
      }
    } finally {
      child.dispose();
    }
  });
});

test("T-I1: a spawn that swaps parent fds 2 and 9 lands each at the child's number with its rights", async () => {
  await withAsyncWasiHarness(async (parent) => {
    const two = parent.openFile("/two.txt", "TWO", RIGHTS_ALL);
    const nine = parent.openFile("/nine.txt", "NINE", RIGHTS_ALL);
    expect(parent.wasi.descriptors.dupTo(two, 2, false)).toBe(2);
    expect(parent.wasi.descriptors.dupTo(nine, 9, false)).toBe(9);
    const twoBase = RIGHT_FD_READ | RIGHT_FD_SEEK;
    const nineBase = RIGHT_FD_READ | RIGHT_FD_WRITE | RIGHT_FD_SEEK;
    expect(parent.call("fd_fdstat_set_rights", 2, twoBase, RIGHT_FD_READ)).toBe(0);
    expect(parent.call("fd_fdstat_set_rights", 9, nineBase, RIGHT_FD_WRITE)).toBe(0);

    const parentClient = new WorkerProcessClient({
      transport: createWorkerProcessTransport({ pid: 1, job: 1, cwd: "/" }),
      descriptors: parent.wasi.descriptors,
      codec: createFilesystemDescriptorCodec(parent.fs),
      postMessage() {},
    });
    const plan = parentClient.ownerRequest(1, {
      executable: "/bin/child",
      argv: ["child"],
      env: {},
      cwd: "/",
      job: -1,
      fds: [
        { child: 9, parent: 2 },
        { child: 2, parent: 9 },
      ],
    });
    const tokens = (plan.request.resources as { readonly kernelFd: number }[]).map(
      (wire): FilesystemKernelFdToken => ({
        kind: "filesystem",
        resource: "file",
        kernelFd: wire.kernelFd,
      }),
    );
    const { staged, connection } = await stageTestVfsSuccessor(
      parent.fs.connection,
      tokens.map((token) => token.kernelFd),
    );
    staged.publish();
    const childFs = new VfsRuntimeClient(connection.client);
    const child = createWasiHarness({
      fs: childFs,
      disposeConn: () => {
        childFs.dispose();
        connection.dispose();
      },
    });
    try {
      installWorkerBindings(
        {
          ...createWorkerProcessTransport({ pid: 2, job: 1, cwd: "/" }),
          bindings: plan.request.bindings,
          resources: tokens.map((token, index) =>
            structuredClone({ ...token, kernelFd: staged.kernelFds[index]! }),
          ),
        },
        child.wasi.descriptors,
        createFilesystemDescriptorCodec(childFs),
      );
      // Child fd 9 is parent fd 2 and child fd 2 is parent fd 9, each on the kernel slot of its
      // own number, with the exact base and inheriting rights the parent's descriptor had.
      for (const [fd, base, inheriting] of [
        [9, twoBase, RIGHT_FD_READ],
        [2, nineBase, RIGHT_FD_WRITE],
      ] as const) {
        const entry = child.wasi.descriptors.get(fd)!;
        expect(descriptorKernelFd(entry)).toBe(fd);
        expect(entry.rightsBase).toBe(base);
        expect(entry.rightsInheriting).toBe(inheriting);
        const { grant } = describeSlot(childFs.client, fd);
        expect(grant.base).toBe(base);
        expect(grant.inheriting).toBe(inheriting);
      }
      expect(child.readBytes(9, 3)).toEqual({ errno: 0, text: "TWO" });
      expect(child.readBytes(2, 4)).toEqual({ errno: 0, text: "NINE" });
      expect(child.writeBytes(9, "X").errno).toBe(ENOTCAPABLE);
    } finally {
      child.dispose();
    }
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

test("ProcessABI dup, fd_dup, and fd_cloexec mirror into the kernel slot table and propagate EBADF on closed slots", () => {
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

    // Closing the underlying kernel fd makes fd_cloexec return -EBADF (-8), never 0.
    h.fs.client.closeFdSync(kfdClo);
    expect(abi.imports.fd_cloexec!(cloexecFd, 1)).toBe(-EBADF);
    expect(abi.imports.fd_cloexec!(cloexecFd, 2)).toBe(-EBADF);

    // Non-EBADF backend failures (e.g. EIO=29) propagate verbatim without evicting the binding.
    const origSetCloexec = h.fs.descriptorControl.setCloexec;
    h.fs.descriptorControl.setCloexec = () => 29;
    try {
      expect(h.wasi.descriptors.setCloexec(duped, true)).toBe(29);
      expect(abi.imports.fd_cloexec!(duped, 1)).toBe(-29);
      expect(h.wasi.descriptors.get(duped)).toBeDefined();
    } finally {
      h.fs.descriptorControl.setCloexec = origSetCloexec;
    }
  });
});

test("kernel fd limit (EMFILE) and thrown transport errors in dupTo leave descriptions balanced", () => {
  withWasiHarness((h) => {
    const fd = h.openFile("/limit.txt", "data");
    const desc = h.wasi.descriptors.get(fd)!.description;
    const refsBefore = desc.references;

    // A transport error from placeHandle inside dupTo must drop the description retain cleanly.
    const origDup = h.fs.descriptorControl.dupHandle;
    const origPlace = h.fs.descriptorControl.placeHandle;
    h.fs.descriptorControl.placeHandle = () => {
      throw new Error("simulated transport fault");
    };
    try {
      expect(() => h.wasi.descriptors.dupTo(fd, 50, false)).toThrow("simulated transport fault");
      expect(desc.references).toBe(refsBefore);
    } finally {
      h.fs.descriptorControl.placeHandle = origPlace;
    }

    // Kernel EMFILE (-33) from dupHandle and placeHandle propagates cleanly from dupFrom and dupTo.
    h.fs.descriptorControl.dupHandle = () => -33;
    h.fs.descriptorControl.placeHandle = () => -33;
    try {
      expect(h.wasi.descriptors.dupFrom(fd, 0, false)).toBe(-33);
      expect(h.wasi.descriptors.dupTo(fd, 50, false)).toBe(-33);
      expect(desc.references).toBe(refsBefore);
    } finally {
      h.fs.descriptorControl.dupHandle = origDup;
      h.fs.descriptorControl.placeHandle = origPlace;
    }

    // Verify direct kernel EMFILE returns Errno.EMFILE (-33) cleanly when slot table fills.
    const opened: number[] = [];
    try {
      for (;;) {
        try {
          opened.push(h.fs.client.dupSync(descriptorKernelFd(h.wasi.descriptors.get(fd)!)!));
        } catch (err) {
          expect(err).toBeInstanceOf(VfsErrnoError);
          expect((err as VfsErrnoError).errno).toBe(Errno.EMFILE);
          break;
        }
      }
      expect(h.wasi.descriptors.dup(fd)).toBe(-33);
      // dup2 onto an open number replaces that slot, so a full table does not refuse it.
      expect(opened).toContain(55);
      expect(h.wasi.descriptors.dupTo(fd, 55, false)).toBe(55);
      expect(desc.references).toBe(refsBefore + 1);
      expect(h.wasi.descriptors.close(55)).toBe(true);
      expect(desc.references).toBe(refsBefore);
    } finally {
      for (const extra of opened) if (extra !== 55) h.fs.client.closeFdSync(extra);
    }
  });
});

test("ThreadService keeps a closed primary or duplicate binding handle alive for parked sequential reads", async () => {
  await withAsyncWasiHarness(async (h) => {
    const memory = new WebAssembly.Memory({ initial: 1 });
    const service = new ThreadService({
      directory: "test-dir",
      pid: 1,
      memory,
      filesystem: h.fs,
      descriptors: h.wasi.descriptors,
    });
    const origReadAsync = h.fs.readAsync.bind(h.fs);

    const runCloseDuringParkedRead = async (closeDuplicate: boolean) => {
      const fdPrimary = h.openFile(
        closeDuplicate ? "/thread-dup.txt" : "/thread-primary.txt",
        "AABBCCDD",
      );
      const fdDup = h.wasi.descriptors.dup(fdPrimary);
      const targetFd = closeDuplicate ? fdDup : fdPrimary;
      const survivorFd = closeDuplicate ? fdPrimary : fdDup;
      const targetKfd = descriptorKernelFd(h.wasi.descriptors.get(targetFd)!)!;
      const survivorKfd = descriptorKernelFd(h.wasi.descriptors.get(survivorFd)!)!;

      const gate = Promise.withResolvers<void>();
      const entered = Promise.withResolvers<void>();
      let gatedOnce = false;
      h.fs.readAsync = async (handle, count, position, client) => {
        if (!gatedOnce) {
          gatedOnce = true;
          entered.resolve();
          await gate.promise;
        }
        return await origReadAsync(handle, count, position, client);
      };
      try {
        const firstRead = service.submit(
          { thread: { directory: "test-dir", pid: 1, tid: 1 }, sequence: closeDuplicate ? 10 : 1 },
          { kind: "read", fd: targetFd, spans: [{ address: 0, length: 2 }] },
        );
        const parkedRead = service.submit(
          { thread: { directory: "test-dir", pid: 1, tid: 2 }, sequence: closeDuplicate ? 10 : 1 },
          { kind: "read", fd: targetFd, spans: [{ address: 16, length: 2 }] },
        );
        await entered.promise;

        // Close the binding while both the active and queued sequential reads are in flight.
        expect(h.call("fd_close", targetFd)).toBe(0);
        // The closed binding's kernel slot must stay open until its held operations complete.
        expect(h.fs.client.readSlotStatus(targetKfd)).not.toBe("closed");

        gate.resolve();
        expect(await firstRead).toEqual({ kind: "ok", value: 2 });
        expect(await parkedRead).toEqual({ kind: "ok", value: 2 });
        expect(utf8Decode.decode(new Uint8Array(memory.buffer, 0, 2))).toBe("AA");
        expect(utf8Decode.decode(new Uint8Array(memory.buffer, 16, 2))).toBe("BB");

        // Once both operations finish, the closed binding's kernel fd is closed while the sibling lives.
        expect(h.fs.client.readSlotStatus(targetKfd)).toBe("closed");
        expect(h.fs.client.readSlotStatus(survivorKfd)).not.toBe("closed");
        expect(h.readBytes(survivorFd, 2)).toEqual({ errno: 0, text: "CC" });
        expect(h.call("fd_close", survivorFd)).toBe(0);
        expect(h.fs.client.readSlotStatus(survivorKfd)).toBe("closed");
      } finally {
        h.fs.readAsync = origReadAsync;
      }
    };

    await runCloseDuringParkedRead(false);
    await runCloseDuringParkedRead(true);
  });
});

test("exportBindings preserves per-slot kernel rights differences in both sibling orderings", async () => {
  await withAsyncWasiHarness(async (parent) => {
    const fdWritable = parent.openFile("/rights-transfer.txt", "01234567");
    const fdReadOnly = parent.wasi.descriptors.dup(fdWritable);
    const readOnlyKfd = descriptorKernelFd(parent.wasi.descriptors.get(fdReadOnly)!)!;
    narrowKernelRights(parent.fs.client, readOnlyKfd, ALL_KERNEL_RIGHTS & ~FD_RIGHT_WRITE);
    expect((parent.fs.client.readSlot(readOnlyKfd)!.access & SlotAccess.WRITE) === 0).toBe(true);

    const parentClient = new WorkerProcessClient({
      transport: createWorkerProcessTransport({ pid: 1, job: 1, cwd: "/" }),
      descriptors: parent.wasi.descriptors,
      codec: createFilesystemDescriptorCodec(parent.fs),
      postMessage() {},
    });

    const verifyOrder = async (
      firstParentFd: number,
      secondParentFd: number,
      writableFirst: boolean,
    ) => {
      const plan = parentClient.ownerRequest(1, {
        executable: "/bin/child",
        argv: ["child"],
        env: {},
        cwd: "/",
        job: -1,
        fds: [
          { child: 10, parent: firstParentFd },
          { child: 11, parent: secondParentFd },
        ],
      });
      const wireResources = plan.request.resources as {
        readonly kind: "vfs";
        readonly resource: "file" | "directory";
        readonly kernelFd: number;
      }[];
      expect(wireResources.length).toBe(2);
      const { staged, connection: childConn } = await stageTestVfsSuccessor(
        parent.fs.connection,
        wireResources.map((wire) => wire.kernelFd),
      );
      staged.publish();
      const childFs = new VfsRuntimeClient(childConn.client);
      const child = createWasiHarness({
        fs: childFs,
        disposeConn: () => {
          childFs.dispose();
          childConn.dispose();
        },
      });
      try {
        const transport = {
          ...createWorkerProcessTransport({ pid: writableFirst ? 2 : 3, job: 1, cwd: "/" }),
          bindings: plan.request.bindings,
          resources: wireResources.map((wire, idx) =>
            structuredClone({
              kind: "filesystem" as const,
              resource: wire.resource,
              kernelFd: staged.kernelFds[idx]!,
            }),
          ),
        };
        installWorkerBindings(
          transport,
          child.wasi.descriptors,
          createFilesystemDescriptorCodec(childFs),
        );
        const childWritableKfd = descriptorKernelFd(
          child.wasi.descriptors.get(writableFirst ? 10 : 11)!,
        )!;
        const childReadOnlyKfd = descriptorKernelFd(
          child.wasi.descriptors.get(writableFirst ? 11 : 10)!,
        )!;
        expect(childWritableKfd).not.toBe(childReadOnlyKfd);
        expect(childFs.client.readSlot(childWritableKfd)!.descId).toBe(
          childFs.client.readSlot(childReadOnlyKfd)!.descId,
        );

        // The unrestricted child slot writes; the write-restricted one is denied with EACCES.
        expect(childFs.client.writevSync(childWritableKfd, [utf8Encode.encode("w")])).toBe(1);
        try {
          childFs.client.writevSync(childReadOnlyKfd, [utf8Encode.encode("w")]);
          throw new Error("expected EACCES");
        } catch (err) {
          expect(err).toBeInstanceOf(VfsErrnoError);
          expect((err as VfsErrnoError).errno).toBe(Errno.EACCES);
        }
      } finally {
        child.dispose();
      }
    };

    await verifyOrder(fdWritable, fdReadOnly, true);
    await verifyOrder(fdReadOnly, fdWritable, false);
  });
});
