import { expect, test } from "bun:test";
import { ExecStaging } from "../browser/process-broker/exec-staging.js";
import { SharedFilesystem } from "../browser/shared-fs.js";
import {
  DescriptorTable,
  describeResource,
  descriptorKernelFd,
  descriptorSlotDescId,
  descriptorSlotIncarnation,
  type Stream,
} from "../core/descriptors.js";
import { FDFLAG_NONBLOCK } from "../core/fd-flags.js";
import { reopenDescriptor } from "../core/fd-reopen.js";
import {
  RIGHT_FD_FDSTAT_SET_FLAGS,
  RIGHT_FD_FILESTAT_GET,
  RIGHT_FD_READ,
  RIGHT_FD_WRITE,
  RIGHT_POLL_FD_READWRITE,
  RIGHT_SOCK_ACCEPT,
  RIGHT_SOCK_SHUTDOWN,
} from "../core/rights.js";
import { Wasi } from "../core/wasi.js";
import {
  createFilesystemDescriptorCodec,
  isSocketKernelFdToken,
} from "../proc/filesystem-codec.js";
import { ProcessIdentityAllocator } from "../proc/identity.js";
import {
  joinSpawnResources,
  splitSpawnResources,
  type CommittedResource,
} from "../proc/owner/attachment.js";
import { exportExactExecBindings, prepareExactExec } from "../proc/owner/exact-bindings.js";
import { LaneKernel } from "../proc/owner/kernel-lane.js";
import {
  OWNER_DOORBELL_BYTES,
  OwnerRequestLane,
  allocateOwnerRequestArea,
} from "../proc/owner/lane.js";
import { decodeOwnerRequest, encodeOwnerRequest } from "../proc/owner/request-codec.js";
import { ProcessOwnerService, type OwnerPageMessage } from "../proc/owner/service.js";
import type { OwnerSpawnLaunchPayload, OwnerSpawnRequest } from "../proc/owner/spawn.js";
import { PipePublicationRegistry } from "../proc/pipe/registry.js";
import { ExecutableRegistry } from "../proc/registry.js";
import { ProcessSupervisor } from "../proc/supervisor.js";
import { checkInheritedDescriptor } from "../proc/supervisor/helpers.js";
import { ProcessErrno, ProcessError } from "../proc/types.js";
import {
  WorkerProcessClient,
  createWorkerProcessTransport,
  installWorkerBindings,
  workerProcessState,
} from "../proc/worker-client.js";
import { WorkerPipeBroker } from "../proc/worker-pipes.js";
import { Errno, VfsErrnoError, type ErrnoCode } from "../vfs/errno.js";
import {
  CanonicalOfd,
  FD_FLAG_CLOEXEC,
  FD_RIGHT_POLL,
  FD_RIGHT_READ,
  FD_RIGHT_SET_FLAGS,
  FD_RIGHT_SOCK,
  FD_RIGHT_SOCK_SHUTDOWN,
  FD_RIGHT_STAT,
  FD_RIGHT_WRITE,
  MAX_OPEN_FDS_PER_PROCESS,
  ProcessFdTable,
  SLOT_BYTES,
  SLOT_INCARNATION,
  SLOT_WORDS,
  STATUS_FLAG_NONBLOCK,
  SharedSlotTableWriter,
  SlotAccess,
  SlotKind,
  pinSharedSlot,
  readSharedSlot,
  slotIncarnationOf,
  slotTableByteLength,
  unpinSharedSlot,
  type LastRefDrop,
} from "../vfs/kernel/index.js";
import { wasiBaseWithin } from "../vfs/kernel/grant.js";
import { VfsRuntimeClient, type VfsIdentity } from "../vfs/runtime-bridge.js";
import { FcntlFdCmd } from "../vfs/transport/lane-layout.js";
import { guestFunction, guestModule } from "./fixtures/publication-wasm.js";

const ESTALE = 72;
const ENOTCAPABLE = 76;

const ALL_SOCKET_KERNEL_RIGHTS =
  FD_RIGHT_READ |
  FD_RIGHT_WRITE |
  FD_RIGHT_STAT |
  FD_RIGHT_SET_FLAGS |
  FD_RIGHT_POLL |
  FD_RIGHT_SOCK |
  FD_RIGHT_SOCK_SHUTDOWN;

const ALL_SOCKET_WASI_RIGHTS =
  RIGHT_FD_READ |
  RIGHT_FD_WRITE |
  RIGHT_FD_FILESTAT_GET |
  RIGHT_FD_FDSTAT_SET_FLAGS |
  RIGHT_POLL_FD_READWRITE |
  RIGHT_SOCK_ACCEPT |
  RIGHT_SOCK_SHUTDOWN;

const wasiSocketModule = guestModule("wasi_snapshot_preview1", [
  { name: "fd_fdstat_get", parameters: ["i32", "i32"] },
  { name: "fd_fdstat_set_flags", parameters: ["i32", "i32"] },
  { name: "fd_fdstat_set_rights", parameters: ["i32", "i64", "i64"] },
  { name: "fd_close", parameters: ["i32"] },
]);

function makeTestKernelSocketStream(handle: number): Stream {
  return {
    kind: "socket",
    kernelHandle: handle,
    fdflags: 0,
    read: () => 0,
    write: () => 0,
    tryRead: () => 0,
    tryWrite: () => 0,
    readiness: () => ({ readable: true, writable: true, hangup: false }),
    close() {
      // Kernel-backed sockets release via VfsOpcode.CLOSE -> onLastRef, never Stream.close().
    },
    withHandle(nextHandle) {
      return makeTestKernelSocketStream(nextHandle);
    },
  };
}

function findDrop(events: readonly LastRefDrop[], endpointId: number): LastRefDrop | undefined {
  return events.find((e) => e.endpointId === endpointId);
}

function makeLegacySocketStream(): Stream {
  return {
    kind: "socket",
    read: () => 0,
    write: () => 0,
    readiness: () => ({ readable: false, writable: false, hangup: false }),
  };
}

async function waitFor<T>(check: () => T | undefined, timeoutMs = 5_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = check();
    if (value !== undefined) return value;
    if (Date.now() >= deadline) throw new Error("Timed out waiting for condition");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function expectErrno(promise: Promise<unknown>, errno: ErrnoCode): Promise<void> {
  try {
    await promise;
  } catch (err) {
    expect(err).toBeInstanceOf(VfsErrnoError);
    expect((err as VfsErrnoError).errno).toBe(errno);
    return;
  }
  throw new Error(`Expected VfsErrnoError(${errno})`);
}

async function waitUntil(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("Timed out waiting for condition");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

async function withSharedFs(run: (sharedFs: SharedFilesystem) => Promise<void>): Promise<void> {
  const sharedFs = new SharedFilesystem({ storage: "memory" });
  try {
    await sharedFs.ready();
    await run(sharedFs);
  } finally {
    await sharedFs.dispose();
  }
}

function createWasiOverClient(fs: VfsRuntimeClient) {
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
  const instance = new WebAssembly.Instance(wasiSocketModule, wasi.imports(wasiSocketModule));
  wasi.start(instance);
  const view = new DataView(memory.buffer);
  const call = (name: string, ...args: (number | bigint)[]) =>
    guestFunction(instance, name)(...args);
  return { wasi, memory, view, call };
}

test("SLOT_WORDS=5 publishes SLOT_INCARNATION and guards same-OFD dup2 replacement", async () => {
  expect(SLOT_WORDS).toBe(5);
  expect(SLOT_BYTES).toBe(20);
  expect(SLOT_INCARNATION).toBe(4);
  expect(slotTableByteLength(MAX_OPEN_FDS_PER_PROCESS)).toBe(MAX_OPEN_FDS_PER_PROCESS * 20);

  const slots = new SharedSlotTableWriter(
    new SharedArrayBuffer(slotTableByteLength(MAX_OPEN_FDS_PER_PROCESS)),
  );
  const pinWords = new Int32Array(new SharedArrayBuffer(16));
  const table = new ProcessFdTable(100, undefined, { slotTable: slots });

  const ofd = new CanonicalOfd({ kind: "socket-end", endpointId: 77, datagram: false });
  const origFd = table.install(ofd, { rights: ALL_SOCKET_KERNEL_RIGHTS });
  const origEntry = table.require(origFd);
  const origInc = slotIncarnationOf(origEntry.slotId);
  expect(origInc).toBeGreaterThan(0);

  const rawInc = Atomics.load(slots.cells, origFd * SLOT_WORDS + SLOT_INCARNATION);
  expect(rawInc).toBe(origInc);

  const snapBefore = readSharedSlot(slots.cells, origFd)!;
  expect(snapBefore.kind).toBe(SlotKind.SOCKET);
  expect(snapBefore.endpointId).toBe(77);
  expect(snapBefore.descId).toBe(ofd.slotDescId);
  expect(snapBefore.slotIncarnation).toBe(origInc);

  // Create a peer dup of the SAME socket OFD (same descId and endpointId!), then dup2 over origFd.
  const peerFd = table.dup(origFd, {
    attenuateWasiBase: wasiBaseWithin(FD_RIGHT_READ | FD_RIGHT_STAT, true),
  });
  table.dup2(peerFd, origFd);

  const snapAfter = readSharedSlot(slots.cells, origFd)!;
  expect(snapAfter.descId).toBe(snapBefore.descId);
  expect(snapAfter.endpointId).toBe(snapBefore.endpointId);
  expect(snapAfter.slotIncarnation).not.toBe(origInc);

  // Pinning with the stale incarnation fails cleanly and never pollutes pinWords.
  const stalePin = pinSharedSlot(
    slots.cells,
    origFd,
    pinWords,
    0,
    SlotKind.SOCKET,
    SlotAccess.READ,
    undefined,
    origInc,
  );
  expect(stalePin).toBeUndefined();
  expect(Atomics.load(pinWords, 0)).toBe(0);

  // Pinning with the replacement incarnation succeeds.
  const livePin = pinSharedSlot(
    slots.cells,
    origFd,
    pinWords,
    0,
    SlotKind.SOCKET,
    SlotAccess.READ,
    undefined,
    snapAfter.slotIncarnation,
  );
  expect(livePin?.slotIncarnation).toBe(snapAfter.slotIncarnation);
  unpinSharedSlot(pinWords, 0);

  // Guarded F_SETFL / F_SETFD / NARROW_GRANT reject stale expectedIncarnation with ESTALE.
  expect(() => table.setFdFlags(origFd, FD_FLAG_CLOEXEC, origInc)).toThrow(VfsErrnoError);
  try {
    table.setStatusFlags(origFd, STATUS_FLAG_NONBLOCK, origInc);
    throw new Error("expected ESTALE");
  } catch (err) {
    expect(err).toBeInstanceOf(VfsErrnoError);
    expect((err as VfsErrnoError).errno).toBe(Errno.ESTALE);
  }
  try {
    table.narrowGrant(origFd, 0n, 0n, { expectedIncarnation: origInc, kernelRights: true });
    throw new Error("expected ESTALE");
  } catch (err) {
    expect(err).toBeInstanceOf(VfsErrnoError);
    expect((err as VfsErrnoError).errno).toBe(Errno.ESTALE);
  }
  await table.closeAll();
});

test("I1: lastFdClosed fires immediately while pagePinWords holds pin; onLastRef waits for unpin/unregisterPinTable", async () => {
  await withSharedFs(async (sharedFs) => {
    const closedEvents: LastRefDrop[] = [];
    const dropEvents: LastRefDrop[] = [];
    const unsubClosed = sharedFs.host.onLastFdClosed((drop) => closedEvents.push(drop));
    const unsubDrop = sharedFs.host.onLastRefDrop((drop) => dropEvents.push(drop));

    const identity = sharedFs.createIdentity();
    const conn = sharedFs.connect(identity);
    const client = new VfsRuntimeClient(conn);
    const pinTableSab = new SharedArrayBuffer(4096);
    const pinWords = new Int32Array(pinTableSab);
    const tableId = 1;

    try {
      // Ensure the kernel process exists and register the Page-private 4 KiB pin table.
      client.getcwd();
      await sharedFs.host.registerPinTable(tableId, pinTableSab);
      const ctx = await sharedFs.host.getProcessContext(identity.pid);

      const installed = await sharedFs.host.installSocketFds({
        contextKey: ctx.contextKey,
        contextIncarnation: ctx.contextIncarnation,
        ownerToken: 1,
        endpoints: [
          {
            endpointId: 501,
            datagram: false,
            cloexec: false,
            nonBlock: false,
            rights: ALL_SOCKET_KERNEL_RIGHTS,
          },
        ],
      });
      expect(installed.length).toBe(1);
      const { fd: kfd, slotIncarnation } = installed[0]!;
      const slotCells = new Int32Array(identity.slotTable);

      // Pin socket slot via Page-private pagePinWords[3].
      const pinned = pinSharedSlot(
        slotCells,
        kfd,
        pinWords,
        3,
        SlotKind.SOCKET,
        SlotAccess.READ,
        undefined,
        slotIncarnation,
      );
      expect(pinned?.endpointId).toBe(501);

      // Start closing the last fd from the guest lane (will defer onLastRef until pin clears).
      const closePromise = client.client.closeFd(kfd, slotIncarnation);

      // lastFdClosed MUST arrive immediately while pagePinWords[3] still holds the pin!
      const closed = await waitFor(() => findDrop(closedEvents, 501));
      expect(closed.kind).toBe("socket-end");
      expect(closed.endpointId).toBe(501);

      // Give the event loop a moment to verify onLastRef has NOT fired while pinned.
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(findDrop(dropEvents, 501)).toBeUndefined();

      // Unpin -> onLastRef fires and close settles cleanly.
      unpinSharedSlot(pinWords, 3);
      await closePromise;
      const dropped = await waitFor(() => findDrop(dropEvents, 501));
      expect(dropped.endpointId).toBe(501);

      // Second socket: verify unregisterPinTable clears residual words and wakes waiters (I13 witness).
      const [sock2] = await sharedFs.host.installSocketFds({
        contextKey: ctx.contextKey,
        contextIncarnation: ctx.contextIncarnation,
        ownerToken: 1,
        endpoints: [
          {
            endpointId: 502,
            datagram: false,
            cloexec: false,
            nonBlock: false,
            rights: ALL_SOCKET_KERNEL_RIGHTS,
          },
        ],
      });
      const pinned2 = pinSharedSlot(
        slotCells,
        sock2!.fd,
        pinWords,
        7,
        SlotKind.SOCKET,
        SlotAccess.READ,
        undefined,
        sock2!.slotIncarnation,
      );
      expect(pinned2?.endpointId).toBe(502);

      const close2 = client.client.closeFd(sock2!.fd, sock2!.slotIncarnation);
      await waitFor(() => findDrop(closedEvents, 502));
      expect(findDrop(dropEvents, 502)).toBeUndefined();

      await sharedFs.host.unregisterPinTable(tableId);
      expect(Atomics.load(pinWords, 7)).toBe(0);
      await close2;
      await waitFor(() => findDrop(dropEvents, 502));
    } finally {
      unsubClosed();
      unsubDrop();
      client.close();
      await sharedFs.reapProcess(identity);
    }
  });
});

test("transactional installSocketFds, reserveSocketSlot/commitSocketSlot/cancel, EMFILE atomicity, and sibling visibility", async () => {
  await withSharedFs(async (sharedFs) => {
    const identity = sharedFs.createIdentity();
    const conn = sharedFs.connect(identity);
    const siblingConn = sharedFs.connectSibling(identity);
    const client = new VfsRuntimeClient(conn);
    const sibling = new VfsRuntimeClient(siblingConn);
    const slotCells = new Int32Array(identity.slotTable);

    try {
      client.getcwd();
      const ctx = await sharedFs.host.getProcessContext(identity.pid);

      // Pre-publication reserveSocketSlot keeps shared slot invisible to sibling lanes.
      const reserved = await sharedFs.host.reserveSocketSlot({
        contextKey: ctx.contextKey,
        contextIncarnation: ctx.contextIncarnation,
        ownerToken: 42,
      });
      expect(reserved.fd).toBeGreaterThanOrEqual(0);
      expect(readSharedSlot(slotCells, reserved.fd)).toBeUndefined();
      expect(sibling.client.readSlotStatus(reserved.fd)).toBe("closed");

      // Commit publishes canonical slot; sibling immediately sees it.
      const committed = await sharedFs.host.commitSocketSlot({
        reservationId: reserved.reservationId,
        endpointId: 601,
        datagram: false,
        cloexec: true,
        nonBlock: true,
        rights: ALL_SOCKET_KERNEL_RIGHTS,
      });
      expect(committed.fd).toBe(reserved.fd);
      expect(committed.slotIncarnation).toBeGreaterThan(0);

      const siblingSnap = sibling.client.readSlot(committed.fd);
      expect(siblingSnap?.kind).toBe(SlotKind.SOCKET);
      expect(siblingSnap?.endpointId).toBe(601);
      expect(siblingSnap?.cloexec).toBe(true);
      expect(siblingSnap?.nonBlock).toBe(true);
      expect(siblingSnap?.slotIncarnation).toBe(committed.slotIncarnation);

      // cancelSocketSlot frees reservation and causes late commit to fail ECANCELED.
      const r2 = await sharedFs.host.reserveSocketSlot({
        contextKey: ctx.contextKey,
        contextIncarnation: ctx.contextIncarnation,
        ownerToken: 42,
      });
      await sharedFs.host.cancelSocketSlot(r2.reservationId);
      await expectErrno(
        sharedFs.host.commitSocketSlot({
          reservationId: r2.reservationId,
          endpointId: 602,
          datagram: false,
          cloexec: false,
          nonBlock: false,
          rights: ALL_SOCKET_KERNEL_RIGHTS,
        }),
        Errno.ECANCELED,
      );

      // cancelWorkerSocketReservations sweeps all reservations for ownerToken without disturbing other tokens.
      const rOwnerA = await sharedFs.host.reserveSocketSlot({
        contextKey: ctx.contextKey,
        contextIncarnation: ctx.contextIncarnation,
        ownerToken: 77,
      });
      const rOwnerB = await sharedFs.host.reserveSocketSlot({
        contextKey: ctx.contextKey,
        contextIncarnation: ctx.contextIncarnation,
        ownerToken: 88,
      });
      await sharedFs.host.cancelWorkerSocketReservations(77);
      await expectErrno(
        sharedFs.host.commitSocketSlot({
          reservationId: rOwnerA.reservationId,
          endpointId: 603,
          datagram: false,
          cloexec: false,
          nonBlock: false,
          rights: ALL_SOCKET_KERNEL_RIGHTS,
        }),
        Errno.ECANCELED,
      );
      // Cancelled ownerToken is permanently fenced against late reserveSocketSlot and installSocketFds.
      await expectErrno(
        sharedFs.host.reserveSocketSlot({
          contextKey: ctx.contextKey,
          contextIncarnation: ctx.contextIncarnation,
          ownerToken: 77,
        }),
        Errno.ECANCELED,
      );
      await expectErrno(
        sharedFs.host.installSocketFds({
          contextKey: ctx.contextKey,
          contextIncarnation: ctx.contextIncarnation,
          ownerToken: 77,
          endpoints: [
            {
              endpointId: 6031,
              datagram: false,
              cloexec: false,
              nonBlock: false,
              rights: ALL_SOCKET_KERNEL_RIGHTS,
            },
          ],
        }),
        Errno.ECANCELED,
      );
      const committedB = await sharedFs.host.commitSocketSlot({
        reservationId: rOwnerB.reservationId,
        endpointId: 604,
        datagram: false,
        cloexec: false,
        nonBlock: false,
        rights: ALL_SOCKET_KERNEL_RIGHTS,
      });
      expect(committedB.fd).toBe(rOwnerB.fd);

      // Wrong contextIncarnation is rejected with ESRCH.
      await expectErrno(
        sharedFs.host.installSocketFds({
          contextKey: ctx.contextKey,
          contextIncarnation: ctx.contextIncarnation + 99n,
          ownerToken: 1,
          endpoints: [
            {
              endpointId: 605,
              datagram: false,
              cloexec: false,
              nonBlock: false,
              rights: ALL_SOCKET_KERNEL_RIGHTS,
            },
          ],
        }),
        Errno.ESRCH,
      );

      // Atomic EMFILE check: fill up to MAX_OPEN_FDS_PER_PROCESS - 1 in one batch, then installSocketFds(2) leaves 0 partial slots.
      const fillerEndpoints = Array.from({ length: MAX_OPEN_FDS_PER_PROCESS - 3 }, (_, i) => ({
        endpointId: 10_000 + i,
        datagram: false,
        cloexec: false,
        nonBlock: false,
        rights: ALL_SOCKET_KERNEL_RIGHTS,
      }));
      await sharedFs.host.installSocketFds({
        contextKey: ctx.contextKey,
        contextIncarnation: ctx.contextIncarnation,
        ownerToken: 1,
        endpoints: fillerEndpoints,
      });
      await expectErrno(
        sharedFs.host.installSocketFds({
          contextKey: ctx.contextKey,
          contextIncarnation: ctx.contextIncarnation,
          ownerToken: 1,
          endpoints: [
            {
              endpointId: 610,
              datagram: false,
              cloexec: false,
              nonBlock: false,
              rights: ALL_SOCKET_KERNEL_RIGHTS,
            },
            {
              endpointId: 611,
              datagram: false,
              cloexec: false,
              nonBlock: false,
              rights: ALL_SOCKET_KERNEL_RIGHTS,
            },
          ],
        }),
        Errno.EMFILE,
      );

      // The single remaining free slot is still free after atomic EMFILE rollback.
      const lastSlot = await sharedFs.host.reserveSocketSlot({
        contextKey: ctx.contextKey,
        contextIncarnation: ctx.contextIncarnation,
        ownerToken: 99,
      });
      expect(lastSlot.fd).toBeGreaterThanOrEqual(0);
      await sharedFs.host.cancelSocketSlot(lastSlot.reservationId);
    } finally {
      sibling.close();
      client.close();
      sharedFs.detachSibling(siblingConn);
      await sharedFs.reapProcess(identity);
    }
  });
});

test("I2: per-binding socket aliases, independent rights attenuation, live fdflags, F_SETFL refusal, and source-checked fd_reopen", async () => {
  await withSharedFs(async (sharedFs) => {
    const identity = sharedFs.createIdentity();
    const conn = sharedFs.connect(identity);
    const fs = new VfsRuntimeClient(conn);
    const { wasi, view, call } = createWasiOverClient(fs);
    const slotCells = new Int32Array(identity.slotTable);

    try {
      const ctx = await sharedFs.host.getProcessContext(identity.pid);
      const [sock] = await sharedFs.host.installSocketFds({
        contextKey: ctx.contextKey,
        contextIncarnation: ctx.contextIncarnation,
        ownerToken: 1,
        endpoints: [
          {
            endpointId: 701,
            datagram: false,
            cloexec: false,
            nonBlock: false,
            rights: ALL_SOCKET_KERNEL_RIGHTS,
          },
        ],
      });
      const origHandle = fs.adoptKernelFd(sock!.fd, "socket");
      const origStream = makeTestKernelSocketStream(origHandle);
      const origWasiFd = wasi.descriptors.open(origStream, ALL_SOCKET_WASI_RIGHTS, 0n, () =>
        fs.release(origHandle),
      );
      const origKfd = descriptorKernelFd(wasi.descriptors.get(origWasiFd)!)!;
      expect(origKfd).toBe(sock!.fd);

      // Live fdflags: fd_fdstat_set_flags toggles canonical O_NONBLOCK in shared slot table; fd_fdstat_get reads it back.
      expect(call("fd_fdstat_set_flags", origWasiFd, FDFLAG_NONBLOCK)).toBe(0);
      expect(readSharedSlot(slotCells, origKfd)?.nonBlock).toBe(true);
      expect(call("fd_fdstat_get", origWasiFd, 0)).toBe(0);
      expect(view.getUint16(2, true)).toBe(FDFLAG_NONBLOCK);

      // Single-turn atomic attenuated fd_reopen creates a per-binding alias with narrowed kernel rights.
      const aliasRights = RIGHT_FD_READ | RIGHT_FD_FILESTAT_GET | RIGHT_POLL_FD_READWRITE;
      const aliasWasiFd = reopenDescriptor(
        wasi.descriptors,
        fs,
        origWasiFd,
        0,
        0,
        aliasRights,
        0n,
        false,
      );
      expect(aliasWasiFd).toBeGreaterThan(origWasiFd);
      const aliasEntry = wasi.descriptors.get(aliasWasiFd)!;
      const aliasKfd = descriptorKernelFd(aliasEntry)!;
      const aliasInc = descriptorSlotIncarnation(aliasEntry)!;
      expect(aliasKfd).not.toBe(origKfd);
      expect(aliasInc).not.toBe(sock!.slotIncarnation);
      expect(aliasEntry.resource.kind).toBe("socket");
      if (aliasEntry.resource.kind === "socket") {
        expect(aliasEntry.resource.kernelHandle).not.toBe(origHandle);
      }

      // Verify independent socket SlotAccess bits published immediately by atomic dup:
      // POLL works WITHOUT SEEK; WRITE, SET_FLAGS, ACCEPT, SHUTDOWN are all cleared!
      const aliasSlot = readSharedSlot(slotCells, aliasKfd)!;
      expect((aliasSlot.access & SlotAccess.READ) !== 0).toBe(true);
      expect((aliasSlot.access & SlotAccess.STAT) !== 0).toBe(true);
      expect((aliasSlot.access & SlotAccess.POLL) !== 0).toBe(true);
      expect((aliasSlot.access & SlotAccess.SEEK) === 0).toBe(true);
      expect((aliasSlot.access & SlotAccess.WRITE) === 0).toBe(true);
      expect((aliasSlot.access & SlotAccess.SET_FLAGS) === 0).toBe(true);
      expect((aliasSlot.access & SlotAccess.CONNECT) === 0).toBe(true);
      expect((aliasSlot.access & SlotAccess.SHUTDOWN) === 0).toBe(true);
      expect((aliasEntry.rightsBase & RIGHT_POLL_FD_READWRITE) === RIGHT_POLL_FD_READWRITE).toBe(
        true,
      );

      // F_SETFL on alias without FD_RIGHT_SET_FLAGS fails EACCES in kernel & ENOTCAPABLE in WASI.
      expect(() => fs.client.fcntlFdSync(aliasKfd, FcntlFdCmd.F_SETFL, 0n, aliasInc)).toThrow(
        VfsErrnoError,
      );
      try {
        fs.client.fcntlFdSync(aliasKfd, FcntlFdCmd.F_SETFL, 0n, aliasInc);
      } catch (err) {
        expect((err as VfsErrnoError).errno).toBe(Errno.EACCES);
      }
      expect(call("fd_fdstat_set_flags", aliasWasiFd, 0)).toBe(ENOTCAPABLE);

      // DescriptorTable.setRights on a socket publishes narrowed SHUTDOWN / ACCEPT / SET_FLAGS to kernel.
      const dupWasiFd = wasi.descriptors.dup(origWasiFd);
      const dupKfd = descriptorKernelFd(wasi.descriptors.get(dupWasiFd)!)!;
      expect(
        call(
          "fd_fdstat_set_rights",
          dupWasiFd,
          RIGHT_FD_READ | RIGHT_FD_WRITE | RIGHT_SOCK_SHUTDOWN,
          0n,
        ),
      ).toBe(0);
      const dupSlot = readSharedSlot(slotCells, dupKfd)!;
      expect((dupSlot.access & SlotAccess.SHUTDOWN) !== 0).toBe(true);
      expect((dupSlot.access & SlotAccess.CONNECT) === 0).toBe(true);
      expect((dupSlot.access & SlotAccess.SET_FLAGS) === 0).toBe(true);
      expect((dupSlot.access & SlotAccess.POLL) === 0).toBe(true);

      // Closing original fd closes ONLY origKfd; attenuated alias continues operating independently!
      expect(call("fd_close", origWasiFd)).toBe(0);
      expect(readSharedSlot(slotCells, origKfd)).toBeUndefined();
      expect(readSharedSlot(slotCells, aliasKfd)?.endpointId).toBe(701);
      expect(call("fd_fdstat_get", aliasWasiFd, 0)).toBe(0);
      expect(view.getUint16(2, true)).toBe(FDFLAG_NONBLOCK);

      // Replacing source slot between validation and addAlias (fd_reopen) returns -ESTALE (-72).
      const validatedSource = wasi.descriptors.get(aliasWasiFd)!;
      const peerKfd = fs.client.dupSync(aliasKfd);
      // Same-OFD dup2 over aliasKfd bumps slotIncarnation while keeping descId & endpointId identical!
      fs.client.dup2Sync(peerKfd, aliasKfd);
      const reopenedStale = wasi.descriptors.addAlias(validatedSource, {
        rightsBase: RIGHT_FD_READ,
        rightsInheriting: 0n,
      });
      expect(reopenedStale).toBe(-ESTALE);

      // Subsequent table.get(aliasWasiFd) detects same-OFD incarnation change and evicts locally WITHOUT closing replacement!
      expect(wasi.descriptors.get(aliasWasiFd)).toBeUndefined();
      expect(readSharedSlot(slotCells, aliasKfd)?.endpointId).toBe(701);

      fs.client.closeFdSync(peerKfd);
      fs.client.closeFdSync(aliasKfd);
      expect(call("fd_close", dupWasiFd)).toBe(0);
    } finally {
      fs.close();
      await sharedFs.reapProcess(identity);
    }
  });
});

test("real-lane spawn, action-bearing posix_spawn (STAGE_CONTEXT tag=socket), ExecStaging, and Phase 1 fork", async () => {
  await withSharedFs(async (sharedFs) => {
    // 1. Wire codec round-trip for RESOURCE_SOCKET & split/join (including slotIncarnation and vfs-staged socket).
    const { resources, attachment } = splitSpawnResources(
      [{ kind: "socket", kernelFd: 9, slotIncarnation: 42 }],
      undefined,
    );
    expect(resources).toEqual([{ kind: "socket", kernelFd: 9, slotIncarnation: 42 }]);
    expect(attachment).toBeUndefined();

    const encoded = encodeOwnerRequest({
      executable: "/bin/app",
      argv: ["/bin/app"],
      env: {},
      cwd: "/",
      job: 0,
      fds: [{ child: 3, parent: 3 }],
      bindings: [{ fd: 3, reference: 0, rightsBase: RIGHT_FD_READ, rightsInheriting: 0n }],
      resources,
      launchData: false,
    });
    const decoded = decodeOwnerRequest(encoded);
    expect(decoded.resources).toEqual([{ kind: "socket", kernelFd: 9, slotIncarnation: 42 }]);

    const joined = joinSpawnResources(
      [
        { kind: "socket", kernelFd: 4 },
        { kind: "vfs-staged", resource: "socket", kernelFd: 7 },
      ] as CommittedResource[],
      undefined,
      () => ({}) as never,
    );
    expect(joined).toEqual([
      { kind: "socket", kernelFd: 4 },
      { kind: "socket", kernelFd: 7 },
    ]);

    // 2. Spawn admission: kernel-backed socket allowed; legacy non-kernel socket still ENOTSUP.
    const legacyTable = new DescriptorTable();
    const legacyFd = legacyTable.open(makeLegacySocketStream(), RIGHT_FD_READ, 0n);
    expect(() => checkInheritedDescriptor(legacyTable, legacyFd)).toThrow(ProcessError);
    try {
      checkInheritedDescriptor(legacyTable, legacyFd);
    } catch (err) {
      expect((err as ProcessError).errno).toBe(ProcessErrno.NOTSUP);
    }

    // 3. Full live kernel: spawnFds, STAGE_CONTEXT (posix_spawn with socket dup2 + CLOEXEC), ExecStaging, and Phase 1 fork!
    const parentIdentity = sharedFs.createIdentity();
    const parentConn = sharedFs.connect(parentIdentity);
    const parentFs = new VfsRuntimeClient(parentConn);
    const { wasi: parentWasi } = createWasiOverClient(parentFs);
    const parentSlots = new Int32Array(parentIdentity.slotTable);

    const spawnLane = sharedFs.openSpawnLane(() => {});
    const kernelLane = new LaneKernel(spawnLane.sab, spawnLane.ownerEpoch);
    const allocator = new ProcessIdentityAllocator();

    try {
      const ctx = await sharedFs.host.getProcessContext(parentIdentity.pid);
      const [sockKeep, sockCloexec] = await sharedFs.host.installSocketFds({
        contextKey: ctx.contextKey,
        contextIncarnation: ctx.contextIncarnation,
        ownerToken: 1,
        endpoints: [
          {
            endpointId: 801,
            datagram: false,
            cloexec: false,
            nonBlock: false,
            rights: FD_RIGHT_READ | FD_RIGHT_WRITE | FD_RIGHT_POLL | FD_RIGHT_SET_FLAGS,
          },
          {
            endpointId: 802,
            datagram: false,
            cloexec: true,
            nonBlock: false,
            rights: ALL_SOCKET_KERNEL_RIGHTS,
          },
        ],
      });

      const keepHandle = parentFs.adoptKernelFd(sockKeep!.fd, "socket");
      const keepFd = parentWasi.descriptors.open(
        makeTestKernelSocketStream(keepHandle),
        RIGHT_FD_READ | RIGHT_FD_WRITE | RIGHT_POLL_FD_READWRITE | RIGHT_FD_FDSTAT_SET_FLAGS,
        0n,
        () => parentFs.release(keepHandle),
      );
      expect(() => checkInheritedDescriptor(parentWasi.descriptors, keepFd)).not.toThrow();

      // WorkerProcessClient.ownerRequest exports kernel-backed socket cleanly.
      const rootTransport = createWorkerProcessTransport({
        identity: allocator.buffer,
        capacity: 8,
      });
      const codec = createFilesystemDescriptorCodec(parentFs);
      const workerClient = new WorkerProcessClient({
        transport: rootTransport,
        descriptors: parentWasi.descriptors,
        codec,
        postMessage() {},
      });
      const plan = workerClient.ownerRequest(1, {
        executable: "/bin/child",
        argv: ["/bin/child"],
        env: {},
        cwd: "/",
        job: 0,
        fds: [{ child: 5, parent: keepFd }],
      });
      expect(plan.request.resources).toEqual([
        { kind: "socket", kernelFd: sockKeep!.fd, slotIncarnation: sockKeep!.slotIncarnation },
      ]);

      // 3a. Action-bearing posix_spawn (STAGE_CONTEXT): dup2 socket onto fd 9, drop CLOEXEC sockCloexec!
      const staged = await kernelLane.stageContext({
        parentPid: parentIdentity.pid,
        childPid: sharedFs.createIdentity().pid,
        dropCloexec: true,
        actions: [{ kind: "dup2", oldFd: sockKeep!.fd, newFd: 9 }],
      });
      const socketEntries = staged.vfsEntries.filter((e) => e.resource === "socket");
      expect(socketEntries.map((e) => e.fd)).toEqual([sockKeep!.fd, 9]);
      expect(socketEntries.some((e) => e.fd === sockCloexec!.fd)).toBe(false);
      expect(socketEntries[0]!.rights).toBe(
        FD_RIGHT_READ | FD_RIGHT_WRITE | FD_RIGHT_POLL | FD_RIGHT_SET_FLAGS,
      );
      await kernelLane.retireContext({ contextKey: staged.childContextKey });

      // 3b. ExecStaging clones SocketKernelFdToken via stageSuccessor and renumbers cleanly!
      const pipes = new WorkerPipeBroker();
      const staging = new ExecStaging(sharedFs, pipes, { discard: () => codec });
      const sourceTransport = {
        ...rootTransport,
        data: { filesystem: parentIdentity },
      };
      const successorTransport = createWorkerProcessTransport({
        identity: allocator.buffer,
        capacity: 8,
      });
      const exported = codec.export(parentWasi.descriptors.get(keepFd)!, 1);
      expect(isSocketKernelFdToken(exported)).toBe(true);
      const stagedExec = await staging.stage(
        successorTransport,
        sourceTransport,
        [exported],
        () => true,
      );
      const stagedTokens = stagedExec.resources;
      expect(stagedTokens.length).toBe(1);
      expect(isSocketKernelFdToken(stagedTokens[0])).toBe(true);
      const childIdentity = (
        successorTransport.data as { readonly filesystem: typeof parentIdentity }
      ).filesystem;
      const childConn = sharedFs.connect(childIdentity);
      const childFs = new VfsRuntimeClient(childConn);
      const childTable = new DescriptorTable();
      childTable.attachKernelControl(childFs.descriptorControl);
      try {
        installWorkerBindings(
          {
            ...successorTransport,
            bindings: [
              {
                fd: 5,
                reference: 0,
                rightsBase:
                  RIGHT_FD_READ |
                  RIGHT_FD_WRITE |
                  RIGHT_POLL_FD_READWRITE |
                  RIGHT_FD_FDSTAT_SET_FLAGS,
                rightsInheriting: 0n,
              },
            ],
            resources: stagedTokens,
          },
          childTable,
          createFilesystemDescriptorCodec(childFs, {
            importSocket: (_kfd, handle) => makeTestKernelSocketStream(handle),
          }),
        );
        const inherited = childTable.get(5)!;
        expect(inherited.resource.kind).toBe("socket");
        const childKfd = descriptorKernelFd(inherited)!;
        const childSlot = readSharedSlot(new Int32Array(childIdentity.slotTable), childKfd)!;
        expect(childSlot.kind).toBe(SlotKind.SOCKET);
        expect(childSlot.endpointId).toBe(801);
        expect(childSlot.descId).toBe(descriptorSlotDescId(parentWasi.descriptors.get(keepFd)!)!);
      } finally {
        childTable.dispose();
        childFs.close();
        await staging.discard(successorTransport);
      }

      // Malformed socket token is rejected by ExecStaging.
      await expect(
        staging.stage(
          successorTransport,
          sourceTransport,
          [{ kind: "socket", kernelFd: -1 }],
          () => true,
        ),
      ).rejects.toMatchObject({ errno: ProcessErrno.INVAL });

      // 3c. Phase 1 fork enter/exit: DescriptorTable rebinds to dedicated child FileHandles while
      // preserving grant slotIncarnation lineage, child closes its own slot + toggles O_NONBLOCK
      // on a sibling, and parent restores cleanly!
      const parentDupFd = parentWasi.descriptors.dup(keepFd);
      const parentKeepBefore = parentWasi.descriptors.get(keepFd)!;
      const parentKeepIncBefore = descriptorSlotIncarnation(parentKeepBefore)!;
      const parentKeepKfd = descriptorKernelFd(parentKeepBefore)!;
      const parentDupKfd = descriptorKernelFd(parentWasi.descriptors.get(parentDupFd)!)!;
      const parentKeepHandleBefore =
        parentKeepBefore.resource.kind === "socket"
          ? parentKeepBefore.resource.kernelHandle
          : undefined;

      const forkChildPid = sharedFs.createIdentity().pid;
      const forkKey = await kernelLane.forkEnterChild(
        parentIdentity.laneId,
        forkChildPid,
        forkChildPid,
      );
      parentWasi.descriptors.enterForkChild();

      const childKeep = parentWasi.descriptors.get(keepFd)!;
      const childKeepInc = descriptorSlotIncarnation(childKeep)!;
      // Grant lineage is preserved across cloneForFork; child receives its own FileHandle.
      expect(childKeepInc).toBe(parentKeepIncBefore);
      expect(readSharedSlot(parentSlots, parentKeepKfd)?.slotIncarnation).toBe(childKeepInc);
      expect(
        childKeep.resource.kind === "socket" ? childKeep.resource.kernelHandle : undefined,
      ).not.toBe(parentKeepHandleBefore);

      // Child toggles O_NONBLOCK on shared OFD via keepFd and closes parentDupFd in child context!
      if (childKeep.resource.kind === "socket" && childKeep.resource.kernelHandle !== undefined) {
        expect(parentFs.setFileFlags(childKeep.resource.kernelHandle, FDFLAG_NONBLOCK)).toBe(0);
      }
      expect(parentWasi.descriptors.close(parentDupFd)).toBe(true);
      expect(readSharedSlot(parentSlots, parentDupKfd)).toBeUndefined();

      // Exit fork child mode: fs kernel re-hydrates parent slot table, DescriptorTable restores parent bindings!
      await kernelLane.forkExitChild(parentIdentity.laneId, forkKey, "exit");
      parentWasi.descriptors.exitForkChild();

      const restoredKeep = parentWasi.descriptors.get(keepFd)!;
      const restoredDup = parentWasi.descriptors.get(parentDupFd)!;
      expect(descriptorSlotIncarnation(restoredKeep)).toBe(parentKeepIncBefore);
      expect(readSharedSlot(parentSlots, parentKeepKfd)?.slotIncarnation).toBe(parentKeepIncBefore);
      // Shared OFD O_NONBLOCK mutation from child is visible on restored parent!
      expect(readSharedSlot(parentSlots, parentKeepKfd)?.nonBlock).toBe(true);
      // Parent's dup slot was NOT closed when child closed its copy!
      expect(restoredDup).toBeDefined();
      expect(readSharedSlot(parentSlots, parentDupKfd)?.endpointId).toBe(801);
    } finally {
      await sharedFs.fenceSpawnLane(spawnLane.laneId);
      sharedFs.releaseSpawnLane(spawnLane.laneId);
      parentWasi.descriptors.dispose();
      parentFs.close();
      await sharedFs.reapProcess(parentIdentity);
    }
  });
});

test("I7: fork rebinding atomically rejects different-OFD and same-OFD dup2 replacements (broader, identical, and narrower rights) with zero pre-validation", async () => {
  await withSharedFs(async (sharedFs) => {
    const parentIdentity = sharedFs.createIdentity();
    const parentConn = sharedFs.connect(parentIdentity);
    const parentFs = new VfsRuntimeClient(parentConn);
    const { wasi: parentWasi } = createWasiOverClient(parentFs);
    const spawnLane = sharedFs.openSpawnLane(() => {});
    const kernelLane = new LaneKernel(spawnLane.sab, spawnLane.ownerEpoch);

    try {
      const ctx = await sharedFs.host.getProcessContext(parentIdentity.pid);
      const [sA, sB, sC, sD, sKeep] = await sharedFs.host.installSocketFds({
        contextKey: ctx.contextKey,
        contextIncarnation: ctx.contextIncarnation,
        ownerToken: 1,
        endpoints: [
          {
            endpointId: 901,
            datagram: false,
            cloexec: false,
            nonBlock: false,
            rights: ALL_SOCKET_KERNEL_RIGHTS,
          },
          {
            endpointId: 902,
            datagram: false,
            cloexec: false,
            nonBlock: false,
            rights: ALL_SOCKET_KERNEL_RIGHTS,
          },
          {
            endpointId: 903,
            datagram: false,
            cloexec: false,
            nonBlock: false,
            rights: ALL_SOCKET_KERNEL_RIGHTS,
          },
          {
            endpointId: 904,
            datagram: false,
            cloexec: false,
            nonBlock: false,
            rights: ALL_SOCKET_KERNEL_RIGHTS,
          },
          {
            endpointId: 905,
            datagram: false,
            cloexec: false,
            nonBlock: false,
            rights: ALL_SOCKET_KERNEL_RIGHTS,
          },
        ],
      });

      const openSock = (kfd: number) => {
        const h = parentFs.adoptKernelFd(kfd, "socket");
        return parentWasi.descriptors.open(
          makeTestKernelSocketStream(h),
          ALL_SOCKET_WASI_RIGHTS,
          0n,
          () => parentFs.release(h),
        );
      };
      const fdA = openSock(sA!.fd);
      const fdB = openSock(sB!.fd);
      const fdC = openSock(sC!.fd);
      const fdD = openSock(sD!.fd);
      const fdKeep = openSock(sKeep!.fd);

      // Narrowed alias of B (READ only), while sB!.fd still holds full rights.
      const fdBRo = reopenDescriptor(
        parentWasi.descriptors,
        parentFs,
        fdB,
        0,
        0,
        RIGHT_FD_READ,
        0n,
        false,
      );
      expect(fdBRo).toBeGreaterThan(0);
      const kfdBRo = descriptorKernelFd(parentWasi.descriptors.get(fdBRo)!)!;

      // Narrowed alias of D (READ only) to replace full-rights sD with narrower same-OFD rights.
      const fdDRo = reopenDescriptor(
        parentWasi.descriptors,
        parentFs,
        fdD,
        0,
        0,
        RIGHT_FD_READ,
        0n,
        false,
      );
      expect(fdDRo).toBeGreaterThan(0);
      const kfdDRo = descriptorKernelFd(parentWasi.descriptors.get(fdDRo)!)!;

      // Sibling-race replacements right before cloneForFork (with ZERO pre-fork validation!):
      // 1. Different-OFD dup2 on fdA.
      parentFs.client.dup2Sync(sKeep!.fd, sA!.fd);
      // 2. Same-OFD dup2 with BROADER rights on fdBRo.
      parentFs.client.dup2Sync(sB!.fd, kfdBRo);
      // 3. Same-OFD dup2 with IDENTICAL rights on fdC.
      const peerC = parentFs.client.dupSync(sC!.fd);
      parentFs.client.dup2Sync(peerC, sC!.fd);
      // 4. Same-OFD dup2 with NARROWER rights on fdD.
      parentFs.client.dup2Sync(kfdDRo, sD!.fd);

      // cloneForFork atomically snapshots each slot's current slotIncarnation; enterForkChild()
      // rejects all four stale bindings without any race-prone pre-check.
      const childPid = sharedFs.createIdentity().pid;
      const forkKey = await kernelLane.forkEnterChild(parentIdentity.laneId, childPid, childPid);
      parentWasi.descriptors.enterForkChild();
      expect(parentWasi.descriptors.get(fdA)).toBeUndefined();
      expect(parentWasi.descriptors.get(fdBRo)).toBeUndefined();
      expect(parentWasi.descriptors.get(fdC)).toBeUndefined();
      expect(parentWasi.descriptors.get(fdD)).toBeUndefined();
      expect(parentWasi.descriptors.get(fdKeep)).toBeDefined();

      // Inside fork child mode, a dup2 on fdKeep allocates a brand-new slotIncarnation.
      const childKeepIncBefore = descriptorSlotIncarnation(parentWasi.descriptors.get(fdKeep)!)!;
      const childPeerKeep = parentFs.client.dupSync(sKeep!.fd);
      parentFs.client.dup2Sync(childPeerKeep, sKeep!.fd);
      expect(parentFs.client.readSlot(sKeep!.fd)?.slotIncarnation).not.toBe(childKeepIncBefore);
      expect(parentWasi.descriptors.get(fdKeep)).toBeUndefined();
      parentFs.client.closeFdSync(childPeerKeep);

      await kernelLane.forkExitChild(parentIdentity.laneId, forkKey, "exit");
      parentWasi.descriptors.exitForkChild();

      // Restored parent table still has fdKeep intact, and stale replaced slots are evicted.
      expect(parentWasi.descriptors.get(fdKeep)).toBeDefined();
      expect(parentWasi.descriptors.get(fdA)).toBeUndefined();
      expect(parentWasi.descriptors.get(fdBRo)).toBeUndefined();
      expect(parentWasi.descriptors.get(fdC)).toBeUndefined();
      expect(parentWasi.descriptors.get(fdD)).toBeUndefined();

      parentFs.client.closeFdSync(peerC);
      parentFs.client.closeFdSync(sA!.fd);
      parentFs.client.closeFdSync(kfdBRo);
      parentFs.client.closeFdSync(sC!.fd);
      parentFs.client.closeFdSync(sD!.fd);
    } finally {
      await sharedFs.fenceSpawnLane(spawnLane.laneId);
      sharedFs.releaseSpawnLane(spawnLane.laneId);
      parentWasi.descriptors.dispose();
      parentFs.close();
      await sharedFs.reapProcess(parentIdentity);
    }
  });
});

test("I2: ProcessSupervisor.spawn duplicates socket handles and attenuated rights without pre-attached child control", async () => {
  await withSharedFs(async (sharedFs) => {
    const identity = sharedFs.createIdentity();
    const conn = sharedFs.connect(identity);
    const fs = new VfsRuntimeClient(conn);
    const { wasi: parentWasi } = createWasiOverClient(fs);
    const slotCells = new Int32Array(identity.slotTable);
    const lastFdClosed: number[] = [];
    sharedFs
      .socketKernelBridge()
      .onSocketLastFdClosed((endpointId) => lastFdClosed.push(endpointId));

    const minimalModule = new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]));
    const registry = new ExecutableRegistry();
    registry.register("child", { module: minimalModule, adapter: "preview1" });
    const launched = new Map<number, () => void>();
    const supervisor = new ProcessSupervisor({
      registry,
      launch(context) {
        context.started();
        launched.set(context.pid, () => context.exit(0));
        return { terminate() {} };
      },
    });
    const rootPid = supervisor.createRoot({ descriptors: parentWasi.descriptors });

    try {
      const ctx = await sharedFs.host.getProcessContext(identity.pid);
      const [sock] = await sharedFs.host.installSocketFds({
        contextKey: ctx.contextKey,
        contextIncarnation: ctx.contextIncarnation,
        ownerToken: 1,
        endpoints: [
          {
            endpointId: 950,
            datagram: false,
            cloexec: false,
            nonBlock: false,
            rights: ALL_SOCKET_KERNEL_RIGHTS,
          },
        ],
      });
      const origHandle = fs.adoptKernelFd(sock!.fd, "socket");
      const fdFull = parentWasi.descriptors.open(
        makeTestKernelSocketStream(origHandle),
        ALL_SOCKET_WASI_RIGHTS,
        0n,
        () => fs.release(origHandle),
      );
      const fdRO = reopenDescriptor(
        parentWasi.descriptors,
        fs,
        fdFull,
        0,
        0,
        RIGHT_FD_READ | RIGHT_FD_FILESTAT_GET,
        0n,
        false,
      );
      expect(fdRO).toBeGreaterThan(fdFull);
      const fdRoKfd = descriptorKernelFd(parentWasi.descriptors.get(fdRO)!)!;

      // Spawn child1 via the real ProcessSupervisor path (creates a fresh DescriptorTable with no
      // pre-attached kernel control) inheriting BOTH aliases of the same OpenDescription.
      const child1Pid = supervisor.spawn(rootPid, {
        executable: "child",
        argv: ["child"],
        env: {},
        cwd: "/",
        job: 0,
        fds: [
          { child: 10, parent: fdFull },
          { child: 11, parent: fdRO },
        ],
      });
      const child1Table = supervisor.get(child1Pid)!.image.descriptors;
      const c1FullKfd = descriptorKernelFd(child1Table.get(10)!)!;
      const c1RoKfd = descriptorKernelFd(child1Table.get(11)!)!;
      expect(c1FullKfd).not.toBe(sock!.fd);
      expect(c1RoKfd).not.toBe(fdRoKfd);
      expect(c1FullKfd).not.toBe(c1RoKfd);
      expect((readSharedSlot(slotCells, c1FullKfd)!.access & SlotAccess.WRITE) !== 0).toBe(true);
      expect((readSharedSlot(slotCells, c1RoKfd)!.access & SlotAccess.READ) !== 0).toBe(true);
      expect((readSharedSlot(slotCells, c1RoKfd)!.access & SlotAccess.WRITE) === 0).toBe(true);

      // Close original fdFull in parent: parent slot frees immediately; spawning child2 with fdRO
      // duplicates fdRO's attenuated handle cleanly.
      expect(parentWasi.descriptors.close(fdFull)).toBe(true);
      expect(readSharedSlot(slotCells, sock!.fd)).toBeUndefined();
      const child2Pid = supervisor.spawn(rootPid, {
        executable: "child",
        argv: ["child"],
        env: {},
        cwd: "/",
        job: 0,
        fds: [{ child: 12, parent: fdRO }],
      });
      const child2Table = supervisor.get(child2Pid)!.image.descriptors;
      const c2RoKfd = descriptorKernelFd(child2Table.get(12)!)!;
      expect(c2RoKfd).not.toBe(fdRoKfd);
      expect((readSharedSlot(slotCells, c2RoKfd)!.access & SlotAccess.READ) !== 0).toBe(true);
      expect((readSharedSlot(slotCells, c2RoKfd)!.access & SlotAccess.WRITE) === 0).toBe(true);

      // Closing fdRO in parent immediately frees parent's slot while all child sockets stay live.
      expect(parentWasi.descriptors.close(fdRO)).toBe(true);
      expect(readSharedSlot(slotCells, fdRoKfd)).toBeUndefined();
      expect(readSharedSlot(slotCells, c1FullKfd)?.endpointId).toBe(950);
      expect(readSharedSlot(slotCells, c1RoKfd)?.endpointId).toBe(950);
      expect(readSharedSlot(slotCells, c2RoKfd)?.endpointId).toBe(950);
      expect(lastFdClosed).toEqual([]);

      // Single primary socket inherited into child3: parent close immediately frees parent slot.
      const [sockSolo] = await sharedFs.host.installSocketFds({
        contextKey: ctx.contextKey,
        contextIncarnation: ctx.contextIncarnation,
        ownerToken: 1,
        endpoints: [
          {
            endpointId: 951,
            datagram: false,
            cloexec: false,
            nonBlock: false,
            rights: ALL_SOCKET_KERNEL_RIGHTS,
          },
        ],
      });
      const soloHandle = fs.adoptKernelFd(sockSolo!.fd, "socket");
      const soloFd = parentWasi.descriptors.open(
        makeTestKernelSocketStream(soloHandle),
        ALL_SOCKET_WASI_RIGHTS,
        0n,
        () => fs.release(soloHandle),
      );
      const child3Pid = supervisor.spawn(rootPid, {
        executable: "child",
        argv: ["child"],
        env: {},
        cwd: "/",
        job: 0,
        fds: [{ child: 13, parent: soloFd }],
      });
      const child3Table = supervisor.get(child3Pid)!.image.descriptors;
      const childSoloKfd = descriptorKernelFd(child3Table.get(13)!)!;
      expect(childSoloKfd).not.toBe(sockSolo!.fd);
      expect(parentWasi.descriptors.close(soloFd)).toBe(true);
      expect(readSharedSlot(slotCells, sockSolo!.fd)).toBeUndefined();
      expect(readSharedSlot(slotCells, childSoloKfd)?.endpointId).toBe(951);

      // Exiting children disposes their supervisor DescriptorTables and frees their duped slots.
      await waitUntil(() => launched.size === 3);
      for (const finish of launched.values()) finish();
      await Promise.all([
        supervisor.waitForExit(rootPid, child1Pid),
        supervisor.waitForExit(rootPid, child2Pid),
        supervisor.waitForExit(rootPid, child3Pid),
      ]);
      expect(readSharedSlot(slotCells, c1FullKfd)).toBeUndefined();
      expect(readSharedSlot(slotCells, c1RoKfd)).toBeUndefined();
      expect(readSharedSlot(slotCells, c2RoKfd)).toBeUndefined();
      expect(readSharedSlot(slotCells, childSoloKfd)).toBeUndefined();
      await waitUntil(() => lastFdClosed.includes(950) && lastFdClosed.includes(951));
    } finally {
      for (const finish of launched.values()) finish();
      await supervisor.dispose();
      parentWasi.descriptors.dispose();
      fs.close();
      await sharedFs.reapProcess(identity);
    }
  });
});

test("I2: dup2 atomically verifies expectedSrcIncarnation on same-OFD and different-OFD replacements", async () => {
  await withSharedFs(async (sharedFs) => {
    const identity = sharedFs.createIdentity();
    const conn = sharedFs.connect(identity);
    const fs = new VfsRuntimeClient(conn);
    const { wasi } = createWasiOverClient(fs);
    const slotCells = new Int32Array(identity.slotTable);

    try {
      const ctx = await sharedFs.host.getProcessContext(identity.pid);
      const [sSrc1, sSrc2, sOther, sDst] = await sharedFs.host.installSocketFds({
        contextKey: ctx.contextKey,
        contextIncarnation: ctx.contextIncarnation,
        ownerToken: 1,
        endpoints: [
          {
            endpointId: 960,
            datagram: false,
            cloexec: false,
            nonBlock: false,
            rights: ALL_SOCKET_KERNEL_RIGHTS,
          },
          {
            endpointId: 961,
            datagram: false,
            cloexec: false,
            nonBlock: false,
            rights: ALL_SOCKET_KERNEL_RIGHTS,
          },
          {
            endpointId: 962,
            datagram: false,
            cloexec: false,
            nonBlock: false,
            rights: FD_RIGHT_READ,
          },
          {
            endpointId: 963,
            datagram: false,
            cloexec: false,
            nonBlock: false,
            rights: ALL_SOCKET_KERNEL_RIGHTS,
          },
        ],
      });

      const openSock = (kfd: number) => {
        const h = fs.adoptKernelFd(kfd, "socket");
        return wasi.descriptors.open(
          makeTestKernelSocketStream(h),
          ALL_SOCKET_WASI_RIGHTS,
          0n,
          () => fs.release(h),
        );
      };
      const fdSrc1 = openSock(sSrc1!.fd);
      const fdSrc2 = openSock(sSrc2!.fd);
      const fdDst = openSock(sDst!.fd);
      const dstHandle = (wasi.descriptors.get(fdDst)!.resource as { kernelHandle: number })
        .kernelHandle;
      const src1Handle = (wasi.descriptors.get(fdSrc1)!.resource as { kernelHandle: number })
        .kernelHandle;
      const src2Handle = (wasi.descriptors.get(fdSrc2)!.resource as { kernelHandle: number })
        .kernelHandle;

      // 1. Different-OFD replacement of sSrc1 between validation and kernel dup2:
      //    dup2Sync and dup2Handle must fail EBADF (-8) and leave sDst untouched!
      fs.client.dup2Sync(sOther!.fd, sSrc1!.fd);
      expect(() =>
        fs.client.dup2Sync(sSrc1!.fd, sDst!.fd, {
          expectedSrcIncarnation: sSrc1!.slotIncarnation,
          expectedDestIncarnation: sDst!.slotIncarnation,
        }),
      ).toThrow(VfsErrnoError);
      expect(fs.descriptorControl.dup2Handle(src1Handle, dstHandle, false)).toBe(-8);
      expect(readSharedSlot(slotCells, sDst!.fd)?.endpointId).toBe(963);
      expect(readSharedSlot(slotCells, sDst!.fd)?.slotIncarnation).toBe(sDst!.slotIncarnation);

      // 2. Same-OFD replacement of sSrc2 (with identical rights) between validation and kernel dup2:
      //    dup2Sync and dup2Handle must ALSO fail EBADF (-8) and leave sDst untouched!
      const peer2 = fs.client.dupSync(sSrc2!.fd);
      fs.client.dup2Sync(peer2, sSrc2!.fd);
      expect(readSharedSlot(slotCells, sSrc2!.fd)?.endpointId).toBe(961);
      expect(readSharedSlot(slotCells, sSrc2!.fd)?.slotIncarnation).not.toBe(
        sSrc2!.slotIncarnation,
      );
      expect(fs.descriptorControl.dup2Handle(src2Handle, dstHandle, false)).toBe(-8);
      expect(readSharedSlot(slotCells, sDst!.fd)?.endpointId).toBe(963);
      expect(readSharedSlot(slotCells, sDst!.fd)?.slotIncarnation).toBe(sDst!.slotIncarnation);

      // 3. DescriptorTable.dupTo when source races after validation evicts stale source & returns -8.
      const baseControl = fs.descriptorControl;
      const raceTable = new DescriptorTable();
      let injectRace = false;
      const [sRaceSrc, sRaceDst, sRaceSub] = await sharedFs.host.installSocketFds({
        contextKey: ctx.contextKey,
        contextIncarnation: ctx.contextIncarnation,
        ownerToken: 1,
        endpoints: [
          {
            endpointId: 964,
            datagram: false,
            cloexec: false,
            nonBlock: false,
            rights: FD_RIGHT_READ,
          },
          {
            endpointId: 965,
            datagram: false,
            cloexec: false,
            nonBlock: false,
            rights: ALL_SOCKET_KERNEL_RIGHTS,
          },
          {
            endpointId: 966,
            datagram: false,
            cloexec: false,
            nonBlock: false,
            rights: ALL_SOCKET_KERNEL_RIGHTS,
          },
        ],
      });
      raceTable.attachKernelControl({
        ...baseControl,
        dup2Handle(srcH, dstH, cloexec) {
          if (injectRace) {
            injectRace = false;
            fs.client.dup2Sync(sRaceSub!.fd, sRaceSrc!.fd);
          }
          return baseControl.dup2Handle(srcH, dstH, cloexec);
        },
      });
      const rSrcH = fs.adoptKernelFd(sRaceSrc!.fd, "socket");
      const rDstH = fs.adoptKernelFd(sRaceDst!.fd, "socket");
      const rSrcFd = raceTable.open(makeTestKernelSocketStream(rSrcH), RIGHT_FD_READ, 0n, () =>
        fs.release(rSrcH),
      );
      const rDstFd = raceTable.open(
        makeTestKernelSocketStream(rDstH),
        ALL_SOCKET_WASI_RIGHTS,
        0n,
        () => fs.release(rDstH),
      );
      injectRace = true;
      expect(raceTable.dupTo(rSrcFd, rDstFd, false)).toBe(-8);
      expect(raceTable.get(rSrcFd)).toBeUndefined();
      expect(readSharedSlot(slotCells, sRaceDst!.fd)?.endpointId).toBe(965);

      raceTable.dispose();
      fs.client.closeFdSync(peer2);
      fs.client.closeFdSync(sOther!.fd);
      fs.client.closeFdSync(sRaceSub!.fd);
      fs.client.closeFdSync(sSrc1!.fd);
      fs.client.closeFdSync(sSrc2!.fd);
      fs.client.closeFdSync(sRaceSrc!.fd);
    } finally {
      wasi.descriptors.dispose();
      fs.close();
      await sharedFs.reapProcess(identity);
    }
  });
});

function createTestOwnerHarness(
  sharedFs: SharedFilesystem,
  parentIdentity: VfsIdentity,
  descriptors: DescriptorTable,
  codec: ReturnType<typeof createFilesystemDescriptorCodec>,
  vfsPidStart: number,
) {
  const launches: OwnerSpawnLaunchPayload[] = [];
  const owner = new ProcessOwnerService({
    postMessage(msg: OwnerPageMessage) {
      if (msg.type === "launch" && msg.payload.kind === "spawn") launches.push(msg.payload);
    },
  });
  const ownerLane = sharedFs.openSpawnLane(() => {});
  const doorbell = new SharedArrayBuffer(OWNER_DOORBELL_BYTES);
  const ownerIds = new ProcessIdentityAllocator();
  const ownerRoot = createWorkerProcessTransport({ identity: ownerIds.buffer, capacity: 8 });
  const pipeRegistry = new PipePublicationRegistry({ processCapacity: 8 });
  pipeRegistry.registerProcess(ownerRoot.pid);
  const vfsAllocator = new SharedArrayBuffer(8);
  Atomics.store(new Int32Array(vfsAllocator), 1, vfsPidStart);
  const area = allocateOwnerRequestArea();
  const imageLane = new OwnerRequestLane(area, doorbell);
  const ownerClient = new WorkerProcessClient({
    transport: ownerRoot,
    descriptors,
    codec,
    postMessage() {},
  });
  owner.handle({ type: "doorbell", doorbell });
  owner.handle({ type: "kernel", lane: ownerLane.sab, epoch: ownerLane.ownerEpoch });
  owner.handle({
    type: "root",
    key: 1,
    directory: ownerRoot.directory,
    identity: ownerIds.buffer,
    pipeRegistry: pipeRegistry.handle(),
    vfsAllocator,
  });
  owner.handle({
    type: "image",
    key: 10,
    root: 1,
    directory: ownerRoot.directory,
    slot: workerProcessState(ownerRoot).slot,
    pid: ownerRoot.pid,
    generation: ownerRoot.generation,
    vfsPid: parentIdentity.pid,
    caller: parentIdentity.caller,
    lane: area.lane,
    body: area.body,
  });
  return {
    launches,
    ownerRoot,
    ownerClient,
    publishAndAwait: (req: OwnerSpawnRequest) => awaitOwnerReply(imageLane, req),
    async close(): Promise<void> {
      owner.handle({ type: "retire-image", key: 10 });
      owner.handle({ type: "release-root", key: 1 });
      owner.handle({ type: "kernel-stopped" });
      await sharedFs.fenceSpawnLane(ownerLane.laneId);
      sharedFs.releaseSpawnLane(ownerLane.laneId);
    },
  };
}

test("I2/I3: spawnFds and ExecStaging atomically refuse sockets substituted after descriptor capture", async () => {
  await withSharedFs(async (sharedFs) => {
    const parentIdentity = sharedFs.createIdentity();
    const parentConn = sharedFs.connect(parentIdentity);
    const parentFs = new VfsRuntimeClient(parentConn);
    const { wasi: parentWasi } = createWasiOverClient(parentFs);
    const spawnLane = sharedFs.openSpawnLane(() => {});
    const kernelLane = new LaneKernel(spawnLane.sab, spawnLane.ownerEpoch);
    const allocator = new ProcessIdentityAllocator();

    try {
      const ctx = await sharedFs.host.getProcessContext(parentIdentity.pid);
      const [s1, s2, sSub] = await sharedFs.host.installSocketFds({
        contextKey: ctx.contextKey,
        contextIncarnation: ctx.contextIncarnation,
        ownerToken: 1,
        endpoints: [
          {
            endpointId: 970,
            datagram: false,
            cloexec: false,
            nonBlock: false,
            rights: FD_RIGHT_READ,
          },
          {
            endpointId: 971,
            datagram: false,
            cloexec: false,
            nonBlock: false,
            rights: FD_RIGHT_READ,
          },
          {
            endpointId: 972,
            datagram: false,
            cloexec: false,
            nonBlock: false,
            rights: ALL_SOCKET_KERNEL_RIGHTS,
          },
        ],
      });
      const h1 = parentFs.adoptKernelFd(s1!.fd, "socket");
      const h2 = parentFs.adoptKernelFd(s2!.fd, "socket");
      const fd1 = parentWasi.descriptors.open(
        makeTestKernelSocketStream(h1),
        RIGHT_FD_READ,
        0n,
        () => parentFs.release(h1),
      );
      const fd2 = parentWasi.descriptors.open(
        makeTestKernelSocketStream(h2),
        RIGHT_FD_READ,
        0n,
        () => parentFs.release(h2),
      );

      const codec = createFilesystemDescriptorCodec(parentFs);
      const captured1 = codec.export(parentWasi.descriptors.get(fd1)!, 1);
      const captured2 = codec.export(parentWasi.descriptors.get(fd2)!, 1);
      expect(isSocketKernelFdToken(captured1) && captured1.slotIncarnation).toBe(
        s1!.slotIncarnation,
      );
      expect(isSocketKernelFdToken(captured2) && captured2.slotIncarnation).toBe(
        s2!.slotIncarnation,
      );

      // Control: spawnFds succeeds while slotIncarnation still matches.
      const okChildPid = sharedFs.createIdentity().pid;
      const clonedOk = await kernelLane.spawnFds(
        parentIdentity.pid,
        okChildPid,
        [s1!.fd],
        [s1!.slotIncarnation],
      );
      expect(clonedOk).toEqual([0]);
      await kernelLane.exitProcess(okChildPid);

      // 1. Different-OFD substitution after capture: real ProcessOwnerService spawn refuses BADF!
      const harness = createTestOwnerHarness(
        sharedFs,
        parentIdentity,
        parentWasi.descriptors,
        codec,
        700,
      );
      const { launches, ownerRoot, ownerClient, publishAndAwait } = harness;

      try {
        // Capture owner spawn requests BEFORE substituting the underlying kernel slots.
        const plan1 = ownerClient.ownerRequest(ownerRoot.pid, {
          executable: "/bin/child",
          argv: ["/bin/child"],
          env: {},
          cwd: "/",
          job: -1,
          fds: [{ child: 3, parent: fd1 }],
        });
        const plan2 = ownerClient.ownerRequest(ownerRoot.pid, {
          executable: "/bin/child",
          argv: ["/bin/child"],
          env: {},
          cwd: "/",
          job: -1,
          fds: [{ child: 3, parent: fd2 }],
        });

        // Control: both ordinary and staged owner spawns succeed while slotIncarnation matches.
        const okOwnerPid = await publishAndAwait(plan1.request);
        expect(okOwnerPid).toBeGreaterThan(0);
        expect(launches.length).toBe(1);
        expect(launches[0]!.transport.resources).toEqual([{ kind: "socket", kernelFd: 0 }]);
        await kernelLane.exitProcess(launches[0]!.vfsPid);

        const stagedPlan1: OwnerSpawnRequest = {
          ...plan1.request,
          stagePreopens: [{ path: "/" }],
        };
        const stagedPlan2: OwnerSpawnRequest = {
          ...plan2.request,
          stagePreopens: [{ path: "/" }],
        };
        const okStagedPid = await publishAndAwait(stagedPlan1);
        expect(okStagedPid).toBeGreaterThan(0);
        expect(launches.length).toBe(2);
        await kernelLane.exitProcess(launches[1]!.vfsPid);

        // Different-OFD substitution after capture: ordinary AND staged owner spawns refuse BADF!
        parentFs.client.dup2Sync(sSub!.fd, s1!.fd);
        expect(await publishAndAwait(plan1.request)).toBe(-ProcessErrno.BADF);
        expect(await publishAndAwait(stagedPlan1)).toBe(-ProcessErrno.BADF);
        expect(launches.length).toBe(2);

        // Same-OFD dup2 substitution after capture: ordinary, staged owner spawn, AND ExecStaging refuse!
        const peer2 = parentFs.client.dupSync(s2!.fd);
        parentFs.client.dup2Sync(peer2, s2!.fd);
        expect(await publishAndAwait(plan2.request)).toBe(-ProcessErrno.BADF);
        expect(await publishAndAwait(stagedPlan2)).toBe(-ProcessErrno.BADF);
        expect(launches.length).toBe(2);

        const rootTransport = createWorkerProcessTransport({
          identity: allocator.buffer,
          capacity: 8,
        });
        const sourceTransport = { ...rootTransport, data: { filesystem: parentIdentity } };
        const successorTransport = createWorkerProcessTransport({
          identity: allocator.buffer,
          capacity: 8,
        });
        const staging = new ExecStaging(sharedFs, new WorkerPipeBroker(), { discard: () => codec });
        await expect(
          staging.stage(successorTransport, sourceTransport, [captured2], () => true),
        ).rejects.toThrow();

        parentFs.client.closeFdSync(peer2);
      } finally {
        await harness.close();
      }

      parentFs.client.closeFdSync(sSub!.fd);
      parentFs.client.closeFdSync(s1!.fd);
      parentFs.client.closeFdSync(s2!.fd);
    } finally {
      await sharedFs.fenceSpawnLane(spawnLane.laneId);
      sharedFs.releaseSpawnLane(spawnLane.laneId);
      parentWasi.descriptors.dispose();
      parentFs.close();
      await sharedFs.reapProcess(parentIdentity);
    }
  });
});

async function awaitOwnerReply(lane: OwnerRequestLane, req: OwnerSpawnRequest): Promise<number> {
  const id = lane.publish(encodeOwnerRequest(req), () => {});
  const deadline = Date.now() + 5_000;
  let reply: number | undefined;
  while ((reply = lane.result(id)) === undefined) {
    if (Date.now() > deadline) throw new Error("owner spawn reply timed out");
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  return reply;
}

test("exact posix_spawn and exact exec preserve canonical socket inheritance, dup2, cloexec, and atomic slotIncarnation verification", async () => {
  await withSharedFs(async (sharedFs) => {
    const parentIdentity = sharedFs.createIdentity();
    const parentConn = sharedFs.connect(parentIdentity);
    const parentFs = new VfsRuntimeClient(parentConn);
    const { wasi: parentWasi } = createWasiOverClient(parentFs);
    const allocator = new ProcessIdentityAllocator();
    const spawnLane = sharedFs.openSpawnLane(() => {});
    const kernelLane = new LaneKernel(spawnLane.sab, spawnLane.ownerEpoch);

    const fsCodec = createFilesystemDescriptorCodec(parentFs);
    const codec = {
      export(descriptor: Parameters<typeof fsCodec.export>[0], pid: number): unknown {
        const kind = descriptor.resource.kind;
        if (kind === "file" || kind === "directory" || kind === "socket") {
          return fsCodec.export(descriptor, pid);
        }
        return { kind: "null-device", fdflags: 0 };
      },
      import: fsCodec.import,
      discard(token: unknown): void {
        if (
          typeof token === "object" &&
          token !== null &&
          "kind" in token &&
          token.kind === "null-device"
        ) {
          return;
        }
        fsCodec.discard(token);
      },
    };
    const harness = createTestOwnerHarness(
      sharedFs,
      parentIdentity,
      parentWasi.descriptors,
      codec,
      900,
    );
    const { launches, ownerRoot, ownerClient, publishAndAwait } = harness;

    try {
      const ctx = await sharedFs.host.getProcessContext(parentIdentity.pid);
      const [s1, s2, sClo, sSub] = await sharedFs.host.installSocketFds({
        contextKey: ctx.contextKey,
        contextIncarnation: ctx.contextIncarnation,
        ownerToken: 1,
        endpoints: [
          {
            endpointId: 980,
            datagram: false,
            cloexec: false,
            nonBlock: false,
            rights: FD_RIGHT_READ | FD_RIGHT_WRITE | FD_RIGHT_POLL,
          },
          {
            endpointId: 981,
            datagram: false,
            cloexec: false,
            nonBlock: false,
            rights: FD_RIGHT_READ,
          },
          {
            endpointId: 982,
            datagram: false,
            cloexec: true,
            nonBlock: false,
            rights: ALL_SOCKET_KERNEL_RIGHTS,
          },
          {
            endpointId: 983,
            datagram: false,
            cloexec: false,
            nonBlock: false,
            rights: ALL_SOCKET_KERNEL_RIGHTS,
          },
        ],
      });
      const h1 = parentFs.adoptKernelFd(s1!.fd, "socket");
      const h2 = parentFs.adoptKernelFd(s2!.fd, "socket");
      const hClo = parentFs.adoptKernelFd(sClo!.fd, "socket");
      const fd1 = parentWasi.descriptors.open(
        makeTestKernelSocketStream(h1),
        RIGHT_FD_READ | RIGHT_FD_WRITE | RIGHT_POLL_FD_READWRITE,
        0n,
        () => parentFs.release(h1),
      );
      const fd2 = parentWasi.descriptors.open(
        makeTestKernelSocketStream(h2),
        RIGHT_FD_READ,
        0n,
        () => parentFs.release(h2),
      );
      const fdClo = parentWasi.descriptors.add(
        describeResource(makeTestKernelSocketStream(hClo), () => parentFs.release(hClo)),
        { rightsBase: RIGHT_FD_READ | RIGHT_FD_WRITE, rightsInheriting: 0n, cloexec: true },
      );
      const legacyFd = parentWasi.descriptors.open(makeLegacySocketStream(), RIGHT_FD_READ, 0n);

      // 1. Exact posix_spawn: surviving legacy non-kernel socket fails NOTSUP.
      const badLegacyPlan = ownerClient.ownerRequest(ownerRoot.pid, {
        executable: "/bin/child",
        argv: ["/bin/child"],
        env: {},
        cwd: "/",
        job: -1,
        fds: [],
        exactDescriptors: true,
      });
      expect(await publishAndAwait(badLegacyPlan.request)).toBe(-ProcessErrno.NOTSUP);

      // 2. Exact posix_spawn closing legacy socket + dup2'ing canonical socket succeeds and drops cloexec socket.
      const exactPlan = ownerClient.ownerRequest(ownerRoot.pid, {
        executable: "/bin/child",
        argv: ["/bin/child"],
        env: {},
        cwd: "/",
        job: -1,
        fds: [],
        exactDescriptors: true,
        fileActions: [
          { kind: "close", fd: legacyFd },
          { kind: "dup2", oldFd: fd1, newFd: 9 },
        ],
      });
      const okPid = await publishAndAwait(exactPlan.request);
      expect(okPid).toBeGreaterThan(0);
      expect(launches.length).toBe(1);
      const launch = launches[0]!;
      const childBindings = launch.transport.bindings.map((b) => ({ ...b }));
      const joined = joinSpawnResources(
        launch.transport.resources as CommittedResource[],
        exactPlan.attachment,
        () => ({}) as never,
        childBindings,
      );
      const b1 = childBindings.find((b) => b.fd === fd1)!;
      const b9 = childBindings.find((b) => b.fd === 9)!;
      expect(childBindings.some((b) => b.fd === fdClo)).toBe(false);
      expect(childBindings.some((b) => b.fd === legacyFd)).toBe(false);
      expect(isSocketKernelFdToken(joined[b1.reference])).toBe(true);
      expect(isSocketKernelFdToken(joined[b9.reference])).toBe(true);
      expect(b9.rightsBase).toBe(RIGHT_FD_READ | RIGHT_FD_WRITE | RIGHT_POLL_FD_READWRITE);
      await kernelLane.exitProcess(launch.vfsPid);

      // 3. Exact exec: refuses surviving legacy socket (NOTSUP), then keeps canonical sockets and drops cloexec socket.
      expect(() => prepareExactExec(parentWasi.descriptors)).toThrow(ProcessError);
      parentWasi.descriptors.close(legacyFd);
      const execPlan = prepareExactExec(parentWasi.descriptors);
      expect(execPlan.entries.some((e) => e.fd === fd1)).toBe(true);
      expect(execPlan.entries.some((e) => e.fd === fd2)).toBe(true);
      expect(execPlan.entries.some((e) => e.fd === fdClo)).toBe(false);
      const execBindings: {
        fd: number;
        reference: number;
        rightsBase: bigint;
        rightsInheriting: bigint;
        preopen?: string;
      }[] = [];
      const execResources: unknown[] = [];
      exportExactExecBindings(execPlan.entries, codec, 1, execBindings, execResources);

      const sourceTransport = {
        ...createWorkerProcessTransport({ identity: allocator.buffer, capacity: 8 }),
        data: { filesystem: parentIdentity },
      };
      const staging = new ExecStaging(sharedFs, new WorkerPipeBroker(), { discard: () => codec });
      const okExecTransport = {
        ...createWorkerProcessTransport({ identity: allocator.buffer, capacity: 8 }),
        exactDescriptors: true,
      };
      const stagedOk = await staging.stage(
        okExecTransport,
        sourceTransport,
        execResources,
        () => true,
      );
      expect(stagedOk.resources.some((tok) => isSocketKernelFdToken(tok))).toBe(true);
      await staging.discard(okExecTransport);

      // 4. Different-OFD substitution after capture: exact posix_spawn refuses BADF!
      parentFs.client.dup2Sync(sSub!.fd, s1!.fd);
      expect(await publishAndAwait(exactPlan.request)).toBe(-ProcessErrno.BADF);
      expect(launches.length).toBe(1);

      // 5. Same-OFD dup2 substitution after capture: both exact posix_spawn and exact ExecStaging refuse!
      const exactPlan2 = ownerClient.ownerRequest(ownerRoot.pid, {
        executable: "/bin/child",
        argv: ["/bin/child"],
        env: {},
        cwd: "/",
        job: -1,
        fds: [],
        exactDescriptors: true,
        fileActions: [{ kind: "close", fd: fd1 }],
      });
      const peer2 = parentFs.client.dupSync(s2!.fd);
      parentFs.client.dup2Sync(peer2, s2!.fd);
      expect(await publishAndAwait(exactPlan2.request)).toBe(-ProcessErrno.BADF);
      const badExecTransport = {
        ...createWorkerProcessTransport({ identity: allocator.buffer, capacity: 8 }),
        exactDescriptors: true,
      };
      await expect(
        staging.stage(badExecTransport, sourceTransport, execResources, () => true),
      ).rejects.toThrow();

      parentFs.client.closeFdSync(peer2);
      parentFs.client.closeFdSync(sSub!.fd);
      parentFs.client.closeFdSync(sClo!.fd);
      parentFs.client.closeFdSync(s2!.fd);
      parentFs.client.closeFdSync(s1!.fd);
    } finally {
      await harness.close();
      await sharedFs.fenceSpawnLane(spawnLane.laneId);
      sharedFs.releaseSpawnLane(spawnLane.laneId);
      parentWasi.descriptors.dispose();
      parentFs.close();
      await sharedFs.reapProcess(parentIdentity);
    }
  });
});
