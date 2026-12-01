import { describe, expect, test } from "bun:test";
import {
  DevfsDriver,
  Errno,
  ProcfsDriver,
  ROOT_CALLER,
  TmpfsDriver,
  VfsEngine,
  VfsErrnoError,
  type ErrnoCode,
} from "../vfs/index.js";
import {
  RuntimeViewClient,
  RuntimeViewHost,
  TakeoverCoordinator,
  VolumeCoordinator,
  parseUuidBytes,
  removeWorkspaceTombstoned,
  type AcquiredVolumeLease,
  type CoordinationChannel,
  type CoordinationMessage,
  type RemovalLifecycleState,
  type TombstoneRemovalBackend,
} from "../vfs/ownership/index.js";
import {
  LANE_TOTAL_BYTES,
  LaneSupervisor,
  MAX_ADMITTED_LANES,
  NAMESPACE_EPOCH_DISABLED,
  NAMESPACE_EPOCH_WRAP_LIMIT,
  VfsGuestClient,
  VfsKernelDispatcher,
  VfsOwnerLostError,
  WORD_NAMESPACE_EPOCH,
  WORD_OWNER_EPOCH,
} from "../vfs/transport/index.js";

const enc = new TextEncoder();
const dec = new TextDecoder();

async function expectErrno(promise: Promise<unknown>, expected: ErrnoCode): Promise<void> {
  try {
    await promise;
    throw new Error(`Expected VfsErrnoError(${expected}), succeeded`);
  } catch (err) {
    expect(err).toBeInstanceOf(VfsErrnoError);
    expect((err as VfsErrnoError).errno).toBe(expected);
  }
}

function createInMemoryCoordinationBus(): () => CoordinationChannel {
  const subscribers = new Set<(msg: CoordinationMessage) => void>();
  return () => {
    const local = new Set<(msg: CoordinationMessage) => void>();
    return {
      postMessage(msg) {
        queueMicrotask(() => {
          for (const fn of Array.from(subscribers)) {
            if (!local.has(fn)) fn(msg);
          }
        });
      },
      subscribe(fn) {
        local.add(fn);
        subscribers.add(fn);
        return () => {
          local.delete(fn);
          subscribers.delete(fn);
        };
      },
      close() {
        for (const fn of local) subscribers.delete(fn);
        local.clear();
      },
    };
  };
}

describe("VFS Phase 1 Transport & Ownership", () => {
  test("68 KiB lane budget, coalesced doorbell, multi-frame >64 KiB readv/writev, and fused readFile", async () => {
    const engine = new VfsEngine();
    await engine.mount({ at: "/", driver: new TmpfsDriver({ budget: engine.tmpfsBudget }) });
    const supervisor = new LaneSupervisor({ maxLanes: 2, ownerEpoch: 7 });
    const dispatcher = new VfsKernelDispatcher(engine, supervisor);

    const lane1 = supervisor.admitLane();
    expect(lane1.view.sab.byteLength).toBe(LANE_TOTAL_BYTES);
    expect(LANE_TOTAL_BYTES).toBe(68 * 1024);
    expect(MAX_ADMITTED_LANES).toBe(30);

    const lane2 = supervisor.admitLane();
    expect(() => supervisor.admitLane()).toThrow(VfsErrnoError); // maxLanes enforced!
    supervisor.releaseLane(lane2.view.laneId);

    const ch = new MessageChannel();
    dispatcher.attachLane(lane1.view, ch.port1);
    const guest = new VfsGuestClient({
      laneId: lane1.view.laneId,
      sab: lane1.view.sab,
      doorbellPort: ch.port2,
      ownerEpoch: lane1.ownerEpoch,
      caller: ROOT_CALLER,
    });

    // Multi-frame writev + readv > 64 KiB (220 KiB across 4 frames via scatter/gather iovecs)
    await guest.mkdir("/data", 0o755);
    const fd = await guest.open("/data/blob.bin", {
      access: "readwrite",
      create: true,
      truncate: true,
    });
    const partA = new Uint8Array(70_000).fill(0x11);
    const partB = new Uint8Array(80_000).fill(0x22);
    const partC = new Uint8Array(70_000).fill(0x33);
    const wrote = await guest.writev(fd, [partA, partB, partC]);
    expect(wrote).toBe(220_000);

    await guest.seek(fd, 0n, "set");
    const rA = new Uint8Array(70_000);
    const rB = new Uint8Array(80_000);
    const rC = new Uint8Array(70_000);
    const readN = await guest.readv(fd, [rA, rB, rC]);
    expect(readN).toBe(220_000);
    expect(rA[0]).toBe(0x11);
    expect(rA[69_999]).toBe(0x11);
    expect(rB[0]).toBe(0x22);
    expect(rC[0]).toBe(0x33);
    expect(rC[69_999]).toBe(0x33);

    // Positioned pread/pwrite preserves shared OFD offset
    const patch = enc.encode("PATCH!");
    expect(await guest.write(fd, patch, 100_000n)).toBe(6);
    const verifyPatch = new Uint8Array(6);
    expect(await guest.read(fd, verifyPatch, 100_000n)).toBe(6);
    expect(dec.decode(verifyPatch)).toBe("PATCH!");
    await guest.closeFd(fd);

    // Explicit fused readFile convenience RPC (both small 1-frame and >64 KiB multi-frame)
    const smallFd = await guest.open("/data/small.txt", { access: "write", create: true });
    await guest.write(smallFd, enc.encode("hello-fused"));
    await guest.closeFd(smallFd);
    const fusedSmall = await guest.readFile("/data/small.txt");
    expect(dec.decode(fusedSmall.bytes)).toBe("hello-fused");
    expect(fusedSmall.version.file.length).toBeGreaterThan(0);

    const fusedLarge = await guest.readFile("/data/blob.bin");
    expect(fusedLarge.bytes.byteLength).toBe(220_000);
    expect(dec.decode(fusedLarge.bytes.subarray(100_000, 100_006))).toBe("PATCH!");

    // Cross-mount operations, symlink/readlink, hardlink, rename, readdir
    await guest.symlink("small.txt", "/data/sym.txt");
    expect(dec.decode(await guest.readlink("/data/sym.txt"))).toBe("small.txt");
    await guest.link("/data/small.txt", "/data/hard.txt");
    await guest.rename("/data/hard.txt", "/data/hard2.txt");
    const entries = await guest.readdir("/data");
    expect(entries.map((e) => dec.decode(e.name))).toEqual([
      "blob.bin",
      "hard2.txt",
      "small.txt",
      "sym.txt",
    ]);

    // Cross-mount rename returns EXDEV, while same-child-mount rename succeeds!
    const childMnt = await engine.mount({
      at: "/child",
      driver: new TmpfsDriver({ budget: engine.tmpfsBudget }),
      createMountPoint: true,
    });
    const cf = await guest.open("/child/one.txt", { access: "write", create: true });
    await guest.write(cf, enc.encode("on-child"));
    await guest.closeFd(cf);
    await guest.rename("/child/one.txt", "/child/two.txt");
    expect(dec.decode((await guest.readFile("/child/two.txt")).bytes)).toBe("on-child");
    await expectErrno(guest.rename("/child/two.txt", "/data/moved.txt"), Errno.EXDEV);
    await engine.unmount(childMnt.id);

    guest.close();
    await dispatcher.close();
  });

  test("namespaceEpoch guest stat/ENOENT cache invalidates on every mutation, mount/unmount, metadata change, host write, virtual mount, and 31-bit wrap", async () => {
    const engine = new VfsEngine();
    await engine.mount({ at: "/", driver: new TmpfsDriver({ budget: engine.tmpfsBudget }) });
    const procDriver = new ProcfsDriver({
      listPids: () => [42],
      getProcess: (pid) =>
        pid === 42
          ? {
              pid: 42,
              ppid: 1,
              uid: 0,
              gid: 0,
              alive: true,
              generation: 1n,
              comm: "sh",
              cmdline: enc.encode("sh"),
              exePath: enc.encode("/bin/sh"),
              fds: [],
            }
          : undefined,
    });
    await engine.mount({ at: "/proc", driver: procDriver, createMountPoint: true });
    await engine.mount({ at: "/dev", driver: new DevfsDriver(), createMountPoint: true });

    const supervisor = new LaneSupervisor({ ownerEpoch: 1, initialNamespaceEpoch: 1 });
    const dispatcher = new VfsKernelDispatcher(engine, supervisor);
    const lane = supervisor.admitLane();
    const ch = new MessageChannel();
    dispatcher.attachLane(lane.view, ch.port1);
    const guest = new VfsGuestClient({
      laneId: lane.view.laneId,
      sab: lane.view.sab,
      doorbellPort: ch.port2,
      ownerEpoch: lane.ownerEpoch,
      caller: ROOT_CALLER,
    });

    // 1. ENOENT cached on tmpfs -> second call hits cache without RPC
    await expectErrno(guest.stat("/missing.txt"), Errno.ENOENT);
    const hitsAfterFirst = guest.cacheStats.hits;
    await expectErrno(guest.stat("/missing.txt"), Errno.ENOENT);
    expect(guest.cacheStats.hits).toBe(hitsAfterFirst + 1);

    // 2. Host creates /missing.txt directly on VfsEngine -> bumps namespaceEpoch -> cache invalidated!
    const rootCap = await engine.openRoot("/");
    const hostFd = await rootCap.open("missing.txt", { access: "write", create: true });
    await hostFd.write(enc.encode("abc"));
    await hostFd.close();
    const createdStat = await guest.stat("/missing.txt");
    expect(createdStat.size).toBe(3n);

    // Second stat hits cache
    const hitsBeforeMeta = guest.cacheStats.hits;
    expect((await guest.stat("/missing.txt")).size).toBe(3n);
    expect(guest.cacheStats.hits).toBe(hitsBeforeMeta + 1);

    // 3. chmod invalidates cache
    await guest.chmod("/missing.txt", 0o600);
    expect((await guest.stat("/missing.txt")).mode & 0o777).toBe(0o600);

    // 4. setTimes invalidates cache
    await guest.setTimes("/missing.txt", 123_000n, 456_000n);
    expect((await guest.stat("/missing.txt")).mtimeNs).toBe(456_000n);

    // 5. truncate invalidates cache
    await guest.truncate("/missing.txt", 1n);
    expect((await guest.stat("/missing.txt")).size).toBe(1n);

    // 6. write via FD invalidates cache
    const wfd = await guest.open("/missing.txt", { access: "write", append: true });
    await guest.write(wfd, enc.encode("xyz"));
    await guest.closeFd(wfd);
    expect((await guest.stat("/missing.txt")).size).toBe(4n);

    // 7. mount & unmount invalidate cache
    await rootCap.mkdir("sub");
    const subBefore = await guest.stat("/sub");
    const subMnt = await engine.mount({
      at: "/sub",
      driver: new TmpfsDriver({ budget: engine.tmpfsBudget }),
    });
    const subMounted = await guest.stat("/sub");
    expect(subMounted.dev).not.toBe(subBefore.dev);
    await engine.unmount(subMnt.id);
    const subUnmounted = await guest.stat("/sub");
    expect(subUnmounted.dev).toBe(subBefore.dev);

    // 8. Virtual drivers (procfs / devfs) are NEVER cached (neither hit nor ENOENT!)
    const hitsBeforeVirtual = guest.cacheStats.hits;
    await guest.stat("/proc/42/status");
    await guest.stat("/proc/42/status");
    await expectErrno(guest.stat("/proc/9999"), Errno.ENOENT);
    await expectErrno(guest.stat("/proc/9999"), Errno.ENOENT);
    await guest.stat("/dev/null");
    await guest.stat("/dev/null");
    expect(guest.cacheStats.hits).toBe(hitsBeforeVirtual);

    await rootCap.close();
    guest.close();
    await dispatcher.close();

    // 9. 31-bit epoch wrap transitions WORD_NAMESPACE_EPOCH safely to sentinel 0 (disabled)
    const wrapEngine = new VfsEngine();
    await wrapEngine.mount({
      at: "/",
      driver: new TmpfsDriver({ budget: wrapEngine.tmpfsBudget }),
    });
    const wrapSup = new LaneSupervisor({
      ownerEpoch: 2,
      initialNamespaceEpoch: NAMESPACE_EPOCH_WRAP_LIMIT - 2,
    });
    const wrapDisp = new VfsKernelDispatcher(wrapEngine, wrapSup);
    const wrapLane = wrapSup.admitLane();
    const wch = new MessageChannel();
    wrapDisp.attachLane(wrapLane.view, wch.port1);
    const wrapGuest = new VfsGuestClient({
      laneId: wrapLane.view.laneId,
      sab: wrapLane.view.sab,
      doorbellPort: wch.port2,
      ownerEpoch: wrapLane.ownerEpoch,
      caller: ROOT_CALLER,
    });

    await wrapGuest.mkdir("/a");
    await wrapGuest.stat("/a");
    await wrapGuest.mkdir("/b"); // reaches WRAP_LIMIT -> transitions permanently to 0 (disabled)
    expect(Atomics.load(wrapLane.view.ctrl, WORD_NAMESPACE_EPOCH)).toBe(NAMESPACE_EPOCH_DISABLED);
    const hitsAtDisable = wrapGuest.cacheStats.hits;
    await wrapGuest.stat("/a");
    await wrapGuest.stat("/a");
    expect(wrapGuest.cacheStats.hits).toBe(hitsAtDisable);

    wrapGuest.close();
    await wrapDisp.close();
  });

  test("signal cancellation arbitrates parked flock -> EINTR, and supervisor terminateOwner wakes blocked guest with OWNER_LOST", async () => {
    const engine = new VfsEngine();
    await engine.mount({ at: "/", driver: new TmpfsDriver({ budget: engine.tmpfsBudget }) });
    const supervisor = new LaneSupervisor({ ownerEpoch: 3 });
    const dispatcher = new VfsKernelDispatcher(engine, supervisor);

    const l1 = supervisor.admitLane();
    const l2 = supervisor.admitLane();
    const ch1 = new MessageChannel();
    const ch2 = new MessageChannel();
    dispatcher.attachLane(l1.view, ch1.port1);
    dispatcher.attachLane(l2.view, ch2.port1);

    const g1 = new VfsGuestClient({
      laneId: l1.view.laneId,
      sab: l1.view.sab,
      doorbellPort: ch1.port2,
      ownerEpoch: l1.ownerEpoch,
      caller: { ...ROOT_CALLER, pid: 10 },
    });
    const g2 = new VfsGuestClient({
      laneId: l2.view.laneId,
      sab: l2.view.sab,
      doorbellPort: ch2.port2,
      ownerEpoch: l2.ownerEpoch,
      caller: { ...ROOT_CALLER, pid: 20 },
    });

    const fd1 = await g1.open("/lock.txt", { access: "readwrite", create: true });
    await g1.flock(fd1, "exclusive");
    const fd2 = await g2.open("/lock.txt", { access: "readwrite" });

    // 1. Parked flock on lane 2 interrupted cleanly by requestCancel() -> EINTR
    const parkedLock = g2.flock(fd2, "exclusive", false);
    await new Promise((r) => setTimeout(r, 15));
    g2.requestCancel();
    await expectErrno(parkedLock, Errno.EINTR);

    // 2. Parked flock on lane 2 woken immediately by supervisor.terminateOwner() -> OWNER_LOST!
    const blockedBeforeCrash = g2.flock(fd2, "exclusive", false);
    await new Promise((r) => setTimeout(r, 15));
    supervisor.terminateOwner("kernel crashed");
    expect(Atomics.load(l2.view.ctrl, WORD_OWNER_EPOCH)).toBe(0);
    await expect(blockedBeforeCrash).rejects.toBeInstanceOf(VfsOwnerLostError);
    // Subsequent guest calls also fail immediately with OWNER_LOST (never hitting cache!)
    await expect(g1.stat("/lock.txt")).rejects.toBeInstanceOf(VfsOwnerLostError);

    g1.close();
    g2.close();
    await dispatcher.close();
  });

  test("real dedicated Worker thread executes blocking Atomics.wait sync syscalls and wakes on OWNER_LOST", async () => {
    const engine = new VfsEngine();
    await engine.mount({ at: "/", driver: new TmpfsDriver({ budget: engine.tmpfsBudget }) });
    const rootCap = await engine.openRoot("/");
    const f = await rootCap.open("from-host.txt", { access: "write", create: true });
    await f.write(enc.encode("hello-sync-worker"));
    await f.close();
    const lockHold = await rootCap.open("owner-loss.lock", { access: "readwrite", create: true });
    await lockHold.lock({ style: "flock", type: "exclusive" });

    const supervisor = new LaneSupervisor({ ownerEpoch: 11 });
    const dispatcher = new VfsKernelDispatcher(engine, supervisor);
    const lane = supervisor.admitLane();
    const ch = new MessageChannel();
    dispatcher.attachLane(lane.view, ch.port1);

    const workerUrl = new URL("./fixtures/vfs-sync-guest-worker.ts", import.meta.url);
    const worker = new Worker(workerUrl.href, { type: "module" });
    try {
      let resolveBlocking!: (msg: Record<string, unknown>) => void;
      const blockingReady = new Promise<Record<string, unknown>>((resolve) => {
        resolveBlocking = resolve;
      });
      const done = new Promise<Record<string, unknown>>((resolve, reject) => {
        worker.onmessage = (ev: MessageEvent) => {
          const msg = ev.data as Record<string, unknown>;
          if (msg.stage === "blocking-on-lock") resolveBlocking(msg);
          else resolve(msg);
        };
        worker.onerror = (ev) => reject(new Error(ev.message));
      });
      worker.postMessage(
        { laneId: lane.view.laneId, sab: lane.view.sab, ownerEpoch: lane.ownerEpoch },
        [ch.port2],
      );
      const mid = await blockingReady;
      expect(mid.fusedText).toBe("hello-sync-worker");
      expect(mid.wroteBytes).toBe(140_000);
      expect(mid.readBytes).toBe(140_000);
      expect(mid.statCacheHits).toBeGreaterThanOrEqual(1);

      // Give the Worker a brief moment to enter blocking Atomics.wait inside flockSync, then terminate!
      await new Promise((r) => setTimeout(r, 20));
      supervisor.terminateOwner("simulated kernel crash");
      const finalMsg = await done;
      expect(finalMsg.ownerLostCaught).toBe(true);
    } finally {
      worker.terminate();
      await lockHold.close();
      await rootCap.close();
      await dispatcher.close();
    }
  });

  test("ownership: UUID-byte acquisition order, reverse unwind, dynamic try-only, cooperative takeover, two-slot tombstone removal, and scoped RuntimeView", async () => {
    // 1. Multi-volume UUID-byte order + handle budget first + reverse unwind on failure + dynamic try-only
    const acquiredOrder: string[] = [];
    const releasedOrder: string[] = [];
    const busyVolumes = new Set<string>();
    const activeDrivers = new Map<string, TmpfsDriver>();
    let reservedHandles = 0;

    const engine = new VfsEngine();
    const provider = {
      async acquire(
        volumeId: string,
        opts: { readonly tryOnly: boolean; readonly readOnly: boolean },
      ) {
        if (busyVolumes.has(volumeId)) {
          throw new VfsErrnoError(
            Errno.EBUSY,
            `Volume ${volumeId} is busy (tryOnly=${opts.tryOnly})`,
          );
        }
        acquiredOrder.push(volumeId);
        let driver = activeDrivers.get(volumeId);
        if (!driver) {
          driver = new TmpfsDriver({ budget: engine.tmpfsBudget, volumeId });
          activeDrivers.set(volumeId, driver);
        }
        return {
          volumeId,
          driver,
          syncBeforeRelease: async () => 42n,
          releaseLease: async () => {
            releasedOrder.push(volumeId);
          },
        } satisfies AcquiredVolumeLease;
      },
    };
    const handleBudget = {
      reserve: (n: number) => {
        if (reservedHandles + n > 10) throw new VfsErrnoError(Errno.EMFILE, "Handle budget full");
        reservedHandles += n;
      },
      release: (n: number) => {
        reservedHandles -= n;
      },
    };

    const coord = new VolumeCoordinator(engine, provider, handleBudget);
    const uuidHigh = "ffffffff-0000-4000-8000-000000000001";
    const uuidLow = "00000001-0000-4000-8000-000000000002";
    const uuidMid = "80000000-0000-4000-8000-000000000003";

    // Caller passes high before low and non-root before root; coordinator MUST acquire low->high and mount / first!
    await coord.mountInitialVolumes([
      {
        volumeId: uuidHigh,
        uuidBytes: parseUuidBytes(uuidHigh),
        mountAt: "/high",
        createMountPoint: true,
        estimatedHandles: 2,
      },
      {
        volumeId: uuidLow,
        uuidBytes: parseUuidBytes(uuidLow),
        mountAt: "/",
        estimatedHandles: 2,
      },
    ]);
    expect(acquiredOrder).toEqual([uuidLow, uuidHigh]);
    expect(reservedHandles).toBe(4);

    // Dynamic mount while already owning volumes is strictly try-only -> immediate EBUSY!
    busyVolumes.add(uuidMid);
    await expectErrno(
      coord.mountDynamicVolume(
        {
          volumeId: uuidMid,
          uuidBytes: parseUuidBytes(uuidMid),
          mountAt: "/mid",
          createMountPoint: true,
        },
        { waitIfEmpty: true },
      ),
      Errno.EBUSY,
    );
    expect(reservedHandles).toBe(4); // handles cleanly released on failed acquisition!

    // Drain releases in reverse acquisition order (high -> low)
    const watermarks = await coord.drainAndReleaseAll();
    expect(watermarks.get(uuidLow)).toBe(42n);
    expect(releasedOrder).toEqual([uuidHigh, uuidLow]);
    expect(reservedHandles).toBe(0);

    // 2. Cooperative takeover: owner releases meta LAST -> successor acquires with watermark; frozen owner -> EBUSY (no steal!)
    const mkChan = createInMemoryCoordinationBus();
    const tkOwner = new TakeoverCoordinator(mkChan());
    const tkNext = new TakeoverCoordinator(mkChan());
    let lockedBy: string | null = "owner-1";
    const events: string[] = [];

    tkOwner.registerOwner({
      ownerId: "owner-1",
      ownsVolume: (id) => id === "vol-1",
      drainAndRelease: async () => {
        events.push("drain-sync-close-extents");
        lockedBy = null;
        events.push("release-meta-last");
        return 99n;
      },
    });
    const acquired = await tkNext.acquireWithTakeover("vol-1", "owner-2", async () => {
      if (lockedBy !== null) throw new VfsErrnoError(Errno.EBUSY, "locked");
      lockedBy = "owner-2";
      return "lease-2";
    });
    expect(acquired.acquired).toBe("lease-2");
    expect(acquired.previousWatermark).toBe(99n);
    expect(events).toEqual(["drain-sync-close-extents", "release-meta-last"]);

    // Frozen owner (no responder releasing) MUST fail with EBUSY after grace (never steals!)
    lockedBy = "frozen-owner";
    await expectErrno(
      tkNext.acquireWithTakeover(
        "vol-frozen",
        "owner-3",
        async () => {
          if (lockedBy !== null) throw new VfsErrnoError(Errno.EBUSY, "locked");
          return "never";
        },
        { graceMs: 40, retryIntervalMs: 10 },
      ),
      Errno.EBUSY,
    );
    tkOwner.close();
    tkNext.close();

    // 3. Two-slot DELETING -> extent remove -> DELETED tombstone removal (with partial-failure resume!)
    const slotStates: [RemovalLifecycleState, RemovalLifecycleState] = ["active", "active"];
    const extents = new Set<number>([0, 1, 2]);
    let failOnExtent1 = true;
    const removalLog: string[] = [];
    const removalBackend: TombstoneRemovalBackend = {
      async openExclusiveExisting(volumeId) {
        return {
          volumeId,
          readLifecycleState: async () => {
            if (slotStates[0] === "deleted" && slotStates[1] === "deleted") return "deleted";
            if (slotStates[0] === "deleting" || slotStates[1] === "deleting") return "deleting";
            return "active";
          },
          publishLifecycleSlot: async (slot, st) => {
            slotStates[slot] = st;
            removalLog.push(`slot${slot}:${st}`);
          },
          listExtentIds: async () => Array.from(extents).sort((a, b) => a - b),
          removeExtent: async (extId) => {
            // Invariant: BOTH meta slots MUST be DELETING before ANY extent is removed!
            expect(slotStates).toEqual(["deleting", "deleting"]);
            if (extId === 1 && failOnExtent1) {
              failOnExtent1 = false;
              throw new VfsErrnoError(Errno.EIO, "Simulated partial extent deletion failure");
            }
            extents.delete(extId);
            removalLog.push(`rm:e${extId}`);
          },
          closeRetainingAnchor: async () => {
            removalLog.push("close-meta-last");
          },
        };
      },
    };

    // Mounted volume refuses removal with EBUSY
    await expectErrno(
      removeWorkspaceTombstoned("ws-rm", removalBackend, { isMountedInRuntime: () => true }),
      Errno.EBUSY,
    );
    // First attempt writes BOTH DELETING slots, removes e0, fails on e1 -> stays DELETING!
    await expectErrno(removeWorkspaceTombstoned("ws-rm", removalBackend), Errno.EIO);
    expect(slotStates).toEqual(["deleting", "deleting"]);
    expect(extents.has(0)).toBe(false);
    expect(extents.has(1)).toBe(true);
    // Authorized retry resumes from DELETING, removes e1+e2, writes BOTH DELETED slots, closes meta last!
    const rmRes = await removeWorkspaceTombstoned("ws-rm", removalBackend);
    expect(rmRes.resumedFromDeleting).toBe(true);
    expect(rmRes.removedExtents).toBe(2);
    expect(slotStates).toEqual(["deleted", "deleted"]);
    expect(removalLog[removalLog.length - 1]).toBe("close-meta-last");

    // 4. Scoped RuntimeView MessagePorts: readOnly enforced, confined to rootPath, revoked on terminateOwner
    const viewEngine = new VfsEngine();
    await viewEngine.mount({
      at: "/",
      driver: new TmpfsDriver({ budget: viewEngine.tmpfsBudget }),
    });
    const vr = await viewEngine.openRoot("/");
    await vr.mkdir("proj");
    const vf = await vr.open("proj/app.txt", { access: "write", create: true });
    await vf.write(enc.encode("scoped-ok"));
    await vf.close();
    await vr.close();

    const viewSup = new LaneSupervisor({ ownerEpoch: 5 });
    const viewHost = new RuntimeViewHost(viewEngine, viewSup);
    const { clientPort } = await viewHost.openScopedView({
      viewId: "popout-1",
      rootPath: "/proj",
      readOnly: true,
      caller: ROOT_CALLER,
    });
    const viewClient = new RuntimeViewClient(clientPort);
    expect(dec.decode((await viewClient.readFile("app.txt")).bytes)).toBe("scoped-ok");
    await expectErrno(viewClient.writeFile("hack.txt", enc.encode("no")), Errno.EROFS);

    // Owner termination immediately revokes view grants and rejects with OWNER_LOST
    viewSup.terminateOwner("tab reload");
    await new Promise((r) => setTimeout(r, 15));
    await expect(viewClient.readFile("app.txt")).rejects.toBeInstanceOf(VfsOwnerLostError);
    viewClient.close();
    await viewHost.close();
  });
});
