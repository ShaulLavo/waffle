import { describe, expect, test } from "bun:test";
import {
  ARCHIVE_FORMAT_V1,
  ARCHIVE_MAGIC,
  type ArchiveErrorCode,
  ArchiveError,
  ArchiveFrameKind,
  DriverFileSpillBacking,
  MemoryPageSpillBacking,
  bytesToHexLower,
  encodeBase64Url,
  encodeDirectoryFrame,
  encodeEndFrame,
  encodeFileEndFrame,
  encodeFileFrame,
  encodeFrame,
  encodeHardlinkFrame,
  encodeHoleFrame,
  encodeManifestFrame,
  exportWorkspaceArchive,
  importWorkspaceArchive,
} from "../vfs/archive/index.js";
import { Sha256Hasher } from "../vfs/diskfs/crc32.js";
import { FaultingMemoryDisk } from "../vfs/diskfs/disk.js";
import { DiskfsDriver } from "../vfs/diskfs/engine.js";
import { Errno, VfsErrnoError, type ErrnoCode } from "../vfs/errno.js";
import {
  TakeoverCoordinator,
  type AcquiredVolumeLease,
  type CoordinationChannel,
  type CoordinationMessage,
  type RemovalLifecycleState,
  type RemovalSlotStates,
  type TombstoneRemovalBackend,
  type VolumeLeaseProvider,
} from "../vfs/ownership/index.js";
import {
  connectVfsRuntimeView,
  createVfsRuntime,
  createWorkspacesApi,
  isVfsRuntimeActive,
  type WorkspaceCatalogStore,
  type WorkspaceInfo,
} from "../vfs/public/index.js";
import { TmpfsBudget, TmpfsDriver } from "../vfs/tmpfs.js";
import { ROOT_CALLER, type CommitReceipt, type VolumeId } from "../vfs/types.js";

const enc = new TextEncoder();
const dec = new TextDecoder();

async function expectErrno(promise: Promise<unknown>, errno: ErrnoCode): Promise<void> {
  try {
    await promise;
    throw new Error(`Expected VfsErrnoError(${errno}), but resolved`);
  } catch (err) {
    expect(err).toBeInstanceOf(VfsErrnoError);
    expect((err as VfsErrnoError).errno).toBe(errno);
  }
}

async function expectArchiveCode(promise: Promise<unknown>, code: ArchiveErrorCode): Promise<void> {
  try {
    await promise;
    throw new Error(`Expected ArchiveError(${code}), but resolved`);
  } catch (err) {
    expect(err).toBeInstanceOf(ArchiveError);
    expect((err as ArchiveError).code).toBe(code);
  }
}

async function collectStream(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const next = await reader.read();
    if (next.done) break;
    chunks.push(next.value);
    total += next.value.byteLength;
  }
  const out = new Uint8Array(total);
  let pos = 0;
  for (const chunk of chunks) {
    out.set(chunk, pos);
    pos += chunk.byteLength;
  }
  return out;
}

function streamFromBytes(bytes: Uint8Array, chunkSize = 1024): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (let i = 0; i < bytes.byteLength; i += chunkSize) {
        controller.enqueue(bytes.subarray(i, Math.min(bytes.byteLength, i + chunkSize)));
      }
      controller.close();
    },
  });
}

function buildArchiveBytes(
  frames: readonly Uint8Array[],
  counts: {
    entries: bigint;
    inodes: bigint;
    logicalBytes: bigint;
    storedBytes: bigint;
  },
  options?: { badDigest?: boolean; trailing?: Uint8Array },
): Uint8Array {
  const hasher = new Sha256Hasher();
  hasher.update(ARCHIVE_MAGIC);
  for (const f of frames) hasher.update(f);
  const sha256 = options?.badDigest ? "0".repeat(64) : bytesToHexLower(hasher.digest());
  const end = encodeEndFrame({ ...counts, sha256 });
  const parts = [ARCHIVE_MAGIC, ...frames, end];
  if (options?.trailing) parts.push(options.trailing);
  let total = 0;
  for (const p of parts) total += p.byteLength;
  const out = new Uint8Array(total);
  let pos = 0;
  for (const p of parts) {
    out.set(p, pos);
    pos += p.byteLength;
  }
  return out;
}

function makeInMemoryWorkspaceEnv() {
  const disks = new Map<string, FaultingMemoryDisk>();
  const leased = new Set<string>();
  const published = new Map<string, WorkspaceInfo>();
  const drafts = new Map<string, WorkspaceInfo>();
  const slotStates = new Map<string, [RemovalLifecycleState, RemovalLifecycleState]>();
  const extents = new Map<string, Set<number>>();
  let seq = 1;

  const makeUuid = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

  const catalog: WorkspaceCatalogStore = {
    async createRecord(name: string): Promise<WorkspaceInfo> {
      const id = makeUuid(seq++);
      const info: WorkspaceInfo = {
        id,
        name,
        backend: "opfs",
        format: "waffle-diskfs-v1",
        retention: "persistent",
      };
      disks.set(id, new FaultingMemoryDisk());
      slotStates.set(id, ["active", "active"]);
      extents.set(id, new Set([0, 1]));
      published.set(id, info);
      return info;
    },
    async createDraftRecord(name: string): Promise<WorkspaceInfo> {
      const id = makeUuid(seq++);
      const info: WorkspaceInfo = {
        id,
        name,
        backend: "opfs",
        format: "waffle-diskfs-v1",
        retention: "persistent",
      };
      disks.set(id, new FaultingMemoryDisk());
      slotStates.set(id, ["active", "active"]);
      extents.set(id, new Set([0]));
      drafts.set(id, info);
      return info;
    },
    async listRecords(): Promise<readonly WorkspaceInfo[]> {
      return Array.from(published.values());
    },
    async getRecord(id: string): Promise<WorkspaceInfo | undefined> {
      return published.get(id);
    },
    async publishImportedRecord(info: WorkspaceInfo): Promise<void> {
      drafts.delete(info.id);
      published.set(info.id, info);
    },
    async deleteDraftRecord(id: string): Promise<void> {
      drafts.delete(id);
      disks.delete(id);
    },
    async markDeleted(volumeId: VolumeId): Promise<void> {
      published.delete(volumeId);
    },
  };

  const leaseProvider: VolumeLeaseProvider = {
    async acquire(volumeId, opts): Promise<AcquiredVolumeLease> {
      if (leased.has(volumeId)) {
        throw new VfsErrnoError(Errno.EBUSY, `Volume ${volumeId} is leased`);
      }
      const disk = disks.get(volumeId);
      if (!disk) throw new VfsErrnoError(Errno.ENOENT, `Unknown volume ${volumeId}`);
      leased.add(volumeId);
      try {
        const driver = await DiskfsDriver.open(disk, {
          formatIfEmpty: true,
          readOnly: opts.readOnly,
          volumeId,
        });
        return {
          volumeId,
          driver,
          async syncBeforeRelease(): Promise<bigint> {
            const r = await driver.sync(0n);
            return r.kind === "durable" ? r.commit : 0n;
          },
          async releaseLease(): Promise<void> {
            try {
              // Persist durable image across handle close (mirrors OPFS reopening durable files)
              disks.set(volumeId, disk.cloneAfterCrash());
              await driver.release();
            } finally {
              leased.delete(volumeId);
            }
          },
        };
      } catch (err) {
        leased.delete(volumeId);
        throw err;
      }
    },
  };

  const removalBackend: TombstoneRemovalBackend = {
    async openExclusiveExisting(volumeId: VolumeId) {
      if (leased.has(volumeId)) throw new VfsErrnoError(Errno.EBUSY, "Busy");
      leased.add(volumeId);
      const slots = slotStates.get(volumeId) ?? ["active", "active"];
      const exts = extents.get(volumeId) ?? new Set<number>();
      return {
        volumeId,
        readLifecycleSlots: async (): Promise<RemovalSlotStates> => [slots[0], slots[1]],
        publishLifecycleSlot: async (slot: 0 | 1, state: "deleting" | "deleted") => {
          slots[slot] = state;
        },
        listExtentIds: async () => Array.from(exts),
        removeExtent: async (extId: number) => {
          exts.delete(extId);
        },
        closeRetainingAnchor: async () => {
          leased.delete(volumeId);
        },
      };
    },
  };

  const listeners = new Set<(msg: CoordinationMessage) => void>();
  const coordinationChannel: CoordinationChannel = {
    postMessage(msg) {
      for (const l of listeners) queueMicrotask(() => l(msg));
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    close() {
      listeners.clear();
    },
  };

  return {
    catalog,
    leaseProvider,
    removalBackend,
    coordinationChannel,
    disks,
    leased,
    published,
    drafts,
  };
}

describe("VFS Phase 1 Public API & Streaming Workspace Archive v1", () => {
  test("createVfsRuntime single-runtime guard, default boot, mid-boot unwind, and forged handle rejection", async () => {
    expect(isVfsRuntimeActive()).toBe(false);

    // Failed mid-boot (missing mount point without createMountPoint) unwinds and releases guard!
    await expectErrno(
      createVfsRuntime({
        mounts: [
          { at: "/", type: "tmpfs" },
          { at: "/missing/sub", type: "tmpfs" },
        ],
      }),
      Errno.ENOENT,
    );
    expect(isVfsRuntimeActive()).toBe(false);

    const runtime = await createVfsRuntime();
    try {
      expect(isVfsRuntimeActive()).toBe(true);
      // Second concurrent runtime on the same page MUST fail synchronously before first await!
      await expectErrno(createVfsRuntime(), Errno.EBUSY);

      const mountPaths = runtime.mounts.list().map((m) => dec.decode(m.at));
      expect(mountPaths).toEqual(["/", "/tmp", "/run", "/proc", "/dev"]);

      const root = await runtime.filesystem.root("/");
      const tmpRoot = await runtime.filesystem.root("/tmp");
      const tmpStat = await tmpRoot.stat(".");
      expect(tmpStat.mode & 0o7777).toBe(0o1777);
      await tmpRoot.close();
      const runRoot = await runtime.filesystem.root("/run");
      const runStat = await runRoot.stat(".");
      expect(runStat.mode & 0o7777).toBe(0o755);
      await runRoot.close();

      // Forged RootedFilesystem handle MUST be rejected by bind() and linkFrom()!
      const forged = { ...root } as unknown as typeof root;
      await expectErrno(runtime.mounts.bind(forged, "/run", { readOnly: true }), Errno.EBADF);
      await expectErrno(root.linkFrom(forged, "a", "b"), Errno.EBADF);

      // tmpfs rejects durability: "durable"!
      const stage = await root.stageFile();
      await stage.write(enc.encode("hello"));
      await stage.finish();
      await expectErrno(
        root.replaceFile("x.txt", stage, { operation: "op-tmpfs", durability: "durable" }),
        Errno.ENOTSUP,
      );

      // Visible replaceFile succeeds on tmpfs, leaves existing hardlinks untouched, and honors stage.seal()!
      const initFd = await root.open("orig.txt", {
        access: "write",
        create: true,
        exclusive: true,
      });
      await initFd.write(enc.encode("v1"));
      await initFd.close();
      await root.link("orig.txt", "alias.txt");

      await stage.seal();
      // replaceContent MUST reject a sealed stage!
      await expectErrno(
        root.replaceContent("orig.txt", stage, {
          operation: "op-rc-sealed",
          durability: "visible",
        }),
        Errno.EINVAL,
      );

      // Runtime EntryCondition validation rejects contradictory untrusted fields!
      await expectErrno(
        root.replaceFile("orig.txt", stage, {
          operation: "op-bad-cond",
          ifVersion: (await root.stat("orig.txt")).version,
          exclusive: true,
          durability: "visible",
        } as never),
        Errno.EINVAL,
      );

      const pub = await root.replaceFile("orig.txt", stage, {
        operation: "op-sealed-replace",
        durability: "visible",
      });
      expect(pub.durability).toBe("visible");
      // Consumed stage abort MUST NOT delete the published file!
      await stage.abort();
      expect(dec.decode((await root.readFile("orig.txt")).bytes)).toBe("hello");
      // Existing hardlink keeps old content because replaceFile swapped a fresh inode!
      expect(dec.decode((await root.readFile("alias.txt")).bytes)).toBe("v1");
      // Published file inherited stage.seal() -> mutating it MUST fail!
      await expectErrno(root.open("orig.txt", { access: "write", truncate: true }), Errno.EPERM);

      // Scoped RuntimeView over real MessagePort (read-only enforces EROFS; dispose revokes!)
      const viewPort = runtime.createViewPort({
        filesystem: { root, writable: false },
        terminals: [{ id: "term-1" }],
        surfaces: [{ id: "surf-1" }],
      });
      const view = await connectVfsRuntimeView(viewPort);
      expect(view.terminals).toEqual([{ id: "term-1" }]);
      expect(view.surfaces).toEqual([{ id: "surf-1" }]);
      expect(dec.decode((await view.filesystem!.readFile("orig.txt")).bytes)).toBe("hello");
      await expectErrno(view.filesystem!.mkdir("nope"), Errno.EROFS);
      view.disconnect();

      await root.close();
    } finally {
      await runtime.dispose();
    }
    expect(isVfsRuntimeActive()).toBe(false);
  });

  test("durable diskfs publication, replaceSymlink, stageTree/publishTree/unpublishTree, and stale-root reconcile", async () => {
    const env = makeInMemoryWorkspaceEnv();
    const ws = await env.catalog.createRecord("main");
    const runtime = await createVfsRuntime(
      {
        mounts: [
          { at: "/", type: "diskfs", workspace: ws.id },
          { at: "/tmp", type: "tmpfs", rootMode: 0o1777, createMountPoint: true },
        ],
      },
      { leaseProvider: env.leaseProvider },
    );

    try {
      const root = await runtime.filesystem.root("/");
      await root.mkdir("dir", { recursive: true });
      const sub = await runtime.filesystem.root("/dir", { binding: "entry" });

      // Durable FileStage -> replaceFile -> DurableReceipt
      const stage = await sub.stageFile({ mode: 0o644 });
      await stage.write(enc.encode("export const x = 42;\n"));
      await stage.finish();
      const saved = await sub.replaceFile("hello.ts", stage, {
        operation: "op-save-1",
        exclusive: true,
        durability: "durable",
      });
      expect(saved.durability).toBe("durable");
      expect(saved.receipt.effect).toBe("published");
      expect(saved.receipt.operation).toBe("op-save-1");
      expect(saved.receipt.volume).toBe(ws.id);

      // replaceSymlink CAS against lstat + durable receipt
      const sym1 = await sub.replaceSymlink("active", "v1", {
        operation: "op-sym-1",
        exclusive: true,
        durability: "durable",
      });
      expect(sym1.receipt.effect).toBe("published");
      const sym2 = await sub.replaceSymlink("active", "v2", {
        operation: "op-sym-2",
        ifVersion: sym1.version,
        durability: "durable",
      });
      expect(dec.decode(await sub.readlink("active"))).toBe("v2");
      expect(sym2.receipt.commit).toBeGreaterThanOrEqual(sym1.receipt.commit);

      // stageTree -> seal -> publishTree -> unpublishTree -> RetirementReceipt
      const treeStage = await sub.stageTree();
      await treeStage.root.mkdir("lib");
      const lf = await treeStage.root.open("lib/index.js", {
        access: "write",
        create: true,
        exclusive: true,
      });
      await lf.write(enc.encode("export default 1;\n"));
      await lf.close();
      const sealed = await treeStage.seal();
      const pubTree = await sub.publishTree("pkg-v1", sealed, {
        operation: "op-tree-pub",
        exclusive: true,
        durability: "durable",
      });
      expect(dec.decode((await sub.readFile("pkg-v1/lib/index.js")).bytes)).toBe(
        "export default 1;\n",
      );
      const retired = await sub.unpublishTree("pkg-v1", {
        operation: "op-tree-unpub",
        ifVersion: pubTree.version,
        durability: "durable",
      });
      expect(retired.effect).toBe("detached-tree");
      expect(retired.removed.file).toBe(pubTree.version.file);

      // Move /dir -> /dir-moved so entry-bound `sub` becomes ESTALE, yet sub.reconcile() STILL works!
      await root.rename("dir", "dir-moved");
      await expectErrno(sub.stat("hello.ts"), Errno.ESTALE);
      const rec = await sub.reconcile("op-save-1");
      expect(rec.status).toBe("committed");
      if (rec.status === "committed") {
        expect(rec.receipt.operation).toBe("op-save-1");
      }
      const rtRec = await runtime.filesystem.reconcile(ws.id, "op-tree-unpub");
      expect(rtRec.status).toBe("committed");

      await sub.close();
      await root.close();
    } finally {
      await runtime.dispose();
    }
  });

  test("standalone workspaces API: catalog-only inspect, open, cooperative takeover, remove, lazy export/import", async () => {
    const env = makeInMemoryWorkspaceEnv();
    const workspaces = createWorkspacesApi({
      catalog: env.catalog,
      leaseProvider: env.leaseProvider,
      coordinationChannel: env.coordinationChannel,
      removalBackend: env.removalBackend,
    });

    const created = await workspaces.create({ name: "alpha" });
    expect((await workspaces.list()).map((w) => w.id)).toEqual([created.id]);
    // Catalog-only inspect MUST NOT open disk or take lease!
    expect(env.leased.size).toBe(0);
    const inspected = await workspaces.inspect(created.id);
    expect(inspected.name).toBe("alpha");
    expect(env.leased.size).toBe(0);

    // Populate workspace through open() session
    const session = await workspaces.open(created.id, { writable: true });
    const f = await session.filesystem.open("note.txt", {
      access: "write",
      create: true,
      exclusive: true,
    });
    await f.write(enc.encode("persistent data"));
    await f.close();
    await session.filesystem.sync();

    // Register cooperative takeover responder on live owner and requestTakeover()
    const ownerCoord = new TakeoverCoordinator(env.coordinationChannel);
    ownerCoord.registerOwner({
      ownerId: "owner-1",
      ownsVolume: (volumeId) => volumeId === created.id,
      async drainAndRelease(volumeId) {
        if (volumeId !== created.id) return 0n;
        await session.close();
        return 7n;
      },
    });
    const takeover = await workspaces.requestTakeover(created.id, { timeoutMs: 500 });
    ownerCoord.close();
    expect(takeover.status).toBe("released");
    if (takeover.status === "released") {
      expect(takeover.lastCommit.commit).toBe(7n);
    }

    // Export -> Import into a new workspace!
    const archiveStream = workspaces.export(created.id);
    const imported = await workspaces.import(archiveStream, { name: "alpha-copy" });
    expect(imported.id).not.toBe(created.id);
    expect(imported.name).toBe("alpha-copy");

    const importedSession = await workspaces.open(imported.id, { writable: false });
    expect(dec.decode((await importedSession.filesystem.readFile("note.txt")).bytes)).toBe(
      "persistent data",
    );
    await importedSession.close();

    // Failed import MUST NOT publish draft workspace into catalog!
    const beforeCount = (await workspaces.list()).length;
    await expectArchiveCode(
      workspaces.import(streamFromBytes(enc.encode("NOTWAFDA")), { name: "bad-import" }),
      "INVALID_MAGIC",
    );
    expect((await workspaces.list()).length).toBe(beforeCount);
    expect(env.drafts.size).toBe(0);

    // Tombstone removal removes workspace from catalog
    await workspaces.remove(created.id);
    expect((await workspaces.list()).map((w) => w.id)).toEqual([imported.id]);
  });

  test("WAFDA001 streaming archive round-trip: raw bytes, holes, distant hardlinks via paged map, symlinks, FIFOs, historical times & seals", async () => {
    const src = new TmpfsDriver({ budget: new TmpfsBudget(16 * 1024 * 1024) });
    // Raw non-UTF-8 byte filename (0xff, 0xfe)
    const rawName = new Uint8Array([0x66, 0xff, 0xfe, 0x2e, 0x62, 0x69, 0x6e]);
    const fileRes = await src.apply(ROOT_CALLER, {
      kind: "create",
      parent: src.rootInode,
      name: rawName,
      nodeKind: "file",
      mode: 0o640,
      uid: 1000,
      gid: 1000,
      exclusive: true,
    });
    const fileIno = fileRes.inode!.ino;
    // Write 4 KiB data, 16 KiB sparse hole, then 4 KiB tail data!
    await src.apply(ROOT_CALLER, {
      kind: "write",
      inode: fileIno,
      offset: 0n,
      bytes: new Uint8Array(4096).fill(0xaa),
      append: false,
    });
    await src.apply(ROOT_CALLER, {
      kind: "write",
      inode: fileIno,
      offset: 20480n,
      bytes: new Uint8Array(4096).fill(0xbb),
      append: false,
    });
    const historicAtime = 1_700_000_000_123_456_789n;
    const historicMtime = 1_650_000_000_987_654_321n;
    const historicCtime = 1_600_000_000_111_222_333n;

    // Create 300 filler files so the hardlink backreference crosses paged map boundaries (256 entries/page)!
    const fillerDir = (
      await src.apply(ROOT_CALLER, {
        kind: "create",
        parent: src.rootInode,
        name: enc.encode("many"),
        nodeKind: "directory",
        mode: 0o755,
        uid: 0,
        gid: 0,
        exclusive: true,
      })
    ).inode!.ino;
    for (let i = 0; i < 300; i++) {
      await src.apply(ROOT_CALLER, {
        kind: "create",
        parent: fillerDir,
        name: enc.encode(`e-${String(i).padStart(4, "0")}`),
        nodeKind: "file",
        mode: 0o644,
        uid: 0,
        gid: 0,
        exclusive: true,
      });
    }

    // Distant hardlink pointing back to `rawName` (archive inode 2 -> >300 entries later!)
    await src.apply(ROOT_CALLER, {
      kind: "link",
      parent: fillerDir,
      name: enc.encode("z-distant-hardlink"),
      targetIno: fileIno,
    });

    // Symlink containing `..` and absolute path (must be stored verbatim without following!)
    await src.apply(ROOT_CALLER, {
      kind: "symlink",
      parent: src.rootInode,
      name: enc.encode("escape-link"),
      target: enc.encode("/etc/../outside/target"),
      uid: 42,
      gid: 43,
    });

    // FIFO entry
    await src.apply(ROOT_CALLER, {
      kind: "create",
      parent: src.rootInode,
      name: enc.encode("pipe.fifo"),
      nodeKind: "fifo",
      mode: 0o600,
      uid: 7,
      gid: 8,
      exclusive: true,
    });

    // Sealed subtree (directory with treeSeal + inodeSeal, child file with inodeSeal)
    const sealedDir = (
      await src.apply(ROOT_CALLER, {
        kind: "create",
        parent: src.rootInode,
        name: enc.encode("sealed-pkg"),
        nodeKind: "directory",
        mode: 0o555,
        uid: 0,
        gid: 0,
        exclusive: true,
      })
    ).inode!.ino;
    const sealedFile = (
      await src.apply(ROOT_CALLER, {
        kind: "create",
        parent: sealedDir,
        name: enc.encode("mod.wasm"),
        nodeKind: "file",
        mode: 0o444,
        uid: 0,
        gid: 0,
        exclusive: true,
      })
    ).inode!.ino;
    await src.apply(ROOT_CALLER, {
      kind: "write",
      inode: sealedFile,
      offset: 0n,
      bytes: new Uint8Array([0x00, 0x61, 0x73, 0x6d]),
      append: false,
    });
    src.restoreArchiveMetadata(fileIno, {
      mode: 0o640,
      uid: 1000,
      gid: 1000,
      atimeNs: historicAtime,
      mtimeNs: historicMtime,
      ctimeNs: historicCtime,
      inodeSeal: false,
      treeSeal: false,
    });
    src.restoreArchiveMetadata(sealedFile, {
      mode: 0o444,
      uid: 0,
      gid: 0,
      atimeNs: historicAtime,
      mtimeNs: historicMtime,
      ctimeNs: historicCtime,
      inodeSeal: true,
      treeSeal: false,
    });
    src.restoreArchiveMetadata(sealedDir, {
      mode: 0o555,
      uid: 0,
      gid: 0,
      atimeNs: historicAtime,
      mtimeNs: historicMtime,
      ctimeNs: historicCtime,
      inodeSeal: true,
      treeSeal: true,
    });

    const archiveBytes = await collectStream(
      exportWorkspaceArchive({
        driver: src,
        sourceUuid: "11111111-1111-4111-8111-111111111111",
        commit: 99n,
      }),
    );

    // Import with maxInodeMapPages = 2 (8 KiB resident RAM!) to prove eviction & reload for distant hardlink!
    const dst = new TmpfsDriver({ budget: new TmpfsBudget(16 * 1024 * 1024) });
    const spillBacking = new MemoryPageSpillBacking();
    let aborted = false;
    const res = await importWorkspaceArchive(
      streamFromBytes(archiveBytes, 777),
      {
        driver: dst,
        restoreMetadata: async (ino, meta) => {
          dst.restoreArchiveMetadata(ino, meta);
        },
        commitDurable: async (): Promise<CommitReceipt> => ({
          kind: "durable",
          volume: "dst-vol",
          commit: 1n,
          throughMutation: 1n,
        }),
        abortCleanup: async () => {
          aborted = true;
        },
      },
      { maxInodeMapPages: 2, inodeMapBacking: spillBacking },
    );

    expect(aborted).toBe(false);
    expect(res.manifest.commit).toBe(99n);
    // Logical size counts unique regular inode sizes once; storedBytes excludes the 16 KiB hole!
    expect(res.logicalBytes).toBe(24576n + 4n);
    expect(res.storedBytes).toBe(8192n + 4n);
    expect(res.maxInodeMapResidentBytes).toBeLessThanOrEqual(8192);

    // Verify raw non-UTF-8 byte filename + sparse contents + distant hardlink share exact inode & nlink=2!
    const restoredFile = await dst.lookup(ROOT_CALLER, dst.rootInode, rawName);
    expect(restoredFile).toBeDefined();
    expect(restoredFile!.inode.nlink).toBe(2n);
    expect(restoredFile!.inode.size).toBe(24576n);
    expect(restoredFile!.inode.uid).toBe(1000);
    expect(restoredFile!.inode.gid).toBe(1000);
    expect(restoredFile!.inode.mode & 0o7777).toBe(0o640);
    expect(restoredFile!.inode.atimeNs).toBe(historicAtime);
    expect(restoredFile!.inode.mtimeNs).toBe(historicMtime);
    expect(restoredFile!.inode.ctimeNs).toBe(historicCtime);

    const restoredMany = await dst.lookup(ROOT_CALLER, dst.rootInode, enc.encode("many"));
    const restoredLink = await dst.lookup(
      ROOT_CALLER,
      restoredMany!.inode.ino,
      enc.encode("z-distant-hardlink"),
    );
    expect(restoredLink!.inode.ino).toBe(restoredFile!.inode.ino);

    const buf = new Uint8Array(24576);
    expect(await dst.readRange(ROOT_CALLER, restoredFile!.inode.ino, 0n, buf)).toBe(24576);
    expect(buf[0]).toBe(0xaa);
    expect(buf[4096]).toBe(0x00);
    expect(buf[20479]).toBe(0x00);
    expect(buf[20480]).toBe(0xbb);

    // Verify symlink target preserved verbatim, FIFO preserved, seals restored!
    const symEntry = await dst.lookup(ROOT_CALLER, dst.rootInode, enc.encode("escape-link"));
    expect(dec.decode((await dst.readlink(ROOT_CALLER, symEntry!.inode.ino)).target)).toBe(
      "/etc/../outside/target",
    );
    const fifoEntry = await dst.lookup(ROOT_CALLER, dst.rootInode, enc.encode("pipe.fifo"));
    expect(fifoEntry!.inode.kind).toBe("fifo");

    const sealedDirEntry = await dst.lookup(ROOT_CALLER, dst.rootInode, enc.encode("sealed-pkg"));
    expect(sealedDirEntry!.inode.treeSealed).toBe(true);
    expect(sealedDirEntry!.inode.inodeSealed).toBe(true);
    const sealedFileEntry = await dst.lookup(
      ROOT_CALLER,
      sealedDirEntry!.inode.ino,
      enc.encode("mod.wasm"),
    );
    expect(sealedFileEntry!.inode.inodeSealed).toBe(true);
  });

  test("WAFDA001 adversarial rejection: duplicate JSON keys, bad digest, trailing bytes, forward/dir hardlinks, unsupported socket, bad seals, limits, abort", async () => {
    const dummyMeta = {
      mode: 0o755,
      uid: 0,
      gid: 0,
      atimeNs: 0n,
      mtimeNs: 0n,
      ctimeNs: 0n,
      inodeSeal: false,
      treeSeal: false,
    };
    const manifest = encodeManifestFrame({
      format: ARCHIVE_FORMAT_V1,
      sourceUuid: "uuid-1",
      features: 0,
      commit: 1n,
    });
    const rootDir = encodeDirectoryFrame({
      inodeId: 1n,
      parentId: 0n,
      name: new Uint8Array(0),
      metadata: dummyMeta,
    });

    const runImport = async (
      bytes: Uint8Array,
      opts?: Parameters<typeof importWorkspaceArchive>[2],
    ) => {
      const dst = new TmpfsDriver();
      let cleaned = false;
      try {
        await importWorkspaceArchive(
          streamFromBytes(bytes),
          {
            driver: dst,
            commitDurable: async () => ({
              kind: "durable",
              volume: "v",
              commit: 1n,
              throughMutation: 1n,
            }),
            abortCleanup: async () => {
              cleaned = true;
            },
          },
          opts,
        );
      } catch (err) {
        expect(cleaned).toBe(true);
        throw err;
      }
    };

    // 1. Duplicate JSON key in control frame!
    const dupManifest = encodeFrame(
      ArchiveFrameKind.MANIFEST,
      enc.encode(
        '{"format":"waffle-diskfs-archive-v1","format":"waffle-diskfs-archive-v1","sourceUuid":"u","features":0,"commit":"1"}',
      ),
    );
    await expectArchiveCode(
      runImport(
        buildArchiveBytes([dupManifest, rootDir], {
          entries: 1n,
          inodes: 1n,
          logicalBytes: 0n,
          storedBytes: 0n,
        }),
      ),
      "INVALID_CONTROL",
    );

    // 2. Non-canonical decimal (-0) and non-canonical base64url (padding '=')!
    const nonCanon = encodeFrame(
      ArchiveFrameKind.MANIFEST,
      enc.encode(
        '{"format":"waffle-diskfs-archive-v1","sourceUuid":"u","features":0,"commit":"01"}',
      ),
    );
    await expectArchiveCode(
      runImport(
        buildArchiveBytes([nonCanon, rootDir], {
          entries: 1n,
          inodes: 1n,
          logicalBytes: 0n,
          storedBytes: 0n,
        }),
      ),
      "INVALID_CONTROL",
    );
    const paddedName = encodeFrame(
      ArchiveFrameKind.DIRECTORY,
      enc.encode(
        '{"inodeId":"2","parentId":"1","name":"YQ==","metadata":{"mode":493,"uid":0,"gid":0,"atimeNs":"0","mtimeNs":"0","ctimeNs":"0","inodeSeal":false,"treeSeal":false}}',
      ),
    );
    await expectArchiveCode(
      runImport(
        buildArchiveBytes([manifest, rootDir, paddedName], {
          entries: 2n,
          inodes: 2n,
          logicalBytes: 0n,
          storedBytes: 0n,
        }),
      ),
      "INVALID_CONTROL",
    );

    // 3. Bad SHA-256 digest & trailing bytes after END!
    await expectArchiveCode(
      runImport(
        buildArchiveBytes(
          [manifest, rootDir],
          { entries: 1n, inodes: 1n, logicalBytes: 0n, storedBytes: 0n },
          { badDigest: true },
        ),
      ),
      "DIGEST_MISMATCH",
    );
    await expectArchiveCode(
      runImport(
        buildArchiveBytes(
          [manifest, rootDir],
          { entries: 1n, inodes: 1n, logicalBytes: 0n, storedBytes: 0n },
          { trailing: new Uint8Array([0x00]) },
        ),
      ),
      "TRAILING_DATA",
    );

    // 4. Forward hardlink & directory hardlink!
    const fwdLink = encodeHardlinkFrame({
      parentId: 1n,
      name: enc.encode("hl"),
      targetInodeId: 99n,
    });
    await expectArchiveCode(
      runImport(
        buildArchiveBytes([manifest, rootDir, fwdLink], {
          entries: 2n,
          inodes: 1n,
          logicalBytes: 0n,
          storedBytes: 0n,
        }),
      ),
      "INVALID_HARDLINK",
    );
    const dirLink = encodeHardlinkFrame({
      parentId: 1n,
      name: enc.encode("dl"),
      targetInodeId: 1n,
    });
    await expectArchiveCode(
      runImport(
        buildArchiveBytes([manifest, rootDir, dirLink], {
          entries: 2n,
          inodes: 1n,
          logicalBytes: 0n,
          storedBytes: 0n,
        }),
      ),
      "INVALID_HARDLINK",
    );

    // 5. Contradictory treeSeal (unsealed file inside sealed directory)!
    const sealedParent = encodeDirectoryFrame({
      inodeId: 2n,
      parentId: 1n,
      name: enc.encode("s"),
      metadata: { ...dummyMeta, inodeSeal: true, treeSeal: true },
    });
    const unsealedChild = encodeFileFrame({
      inodeId: 3n,
      parentId: 2n,
      name: enc.encode("bad"),
      metadata: { ...dummyMeta, inodeSeal: false, treeSeal: false },
      size: 0n,
    });
    const endChild = encodeFileEndFrame({ inodeId: 3n, finalOffset: 0n });
    await expectArchiveCode(
      runImport(
        buildArchiveBytes([manifest, rootDir, sealedParent, unsealedChild, endChild], {
          entries: 3n,
          inodes: 3n,
          logicalBytes: 0n,
          storedBytes: 0n,
        }),
      ),
      "INVALID_SEAL",
    );

    // 6. ArchiveLimits exceeded (sparse maxLogicalBytes) & AbortSignal cancellation!
    const bigSparseFile = encodeFileFrame({
      inodeId: 2n,
      parentId: 1n,
      name: enc.encode("sparse"),
      metadata: dummyMeta,
      size: 1_000_000n,
    });
    const bigHole = encodeHoleFrame(2n, 0n, 1_000_000n);
    const bigEnd = encodeFileEndFrame({ inodeId: 2n, finalOffset: 1_000_000n });
    const sparseBytes = buildArchiveBytes([manifest, rootDir, bigSparseFile, bigHole, bigEnd], {
      entries: 2n,
      inodes: 2n,
      logicalBytes: 1_000_000n,
      storedBytes: 0n,
    });
    await expectArchiveCode(
      runImport(sparseBytes, { limits: { maxLogicalBytes: 4096n } }),
      "LIMIT_EXCEEDED",
    );

    const ac = new AbortController();
    ac.abort();
    await expectArchiveCode(runImport(sparseBytes, { signal: ac.signal }), "ABORTED");

    // 7. Export rejects unsupported persistent entry type (socket)!
    const sockSrc = new TmpfsDriver();
    await sockSrc.apply(ROOT_CALLER, {
      kind: "create",
      parent: sockSrc.rootInode,
      name: enc.encode("app.sock"),
      nodeKind: "socket",
      mode: 0o755,
      uid: 0,
      gid: 0,
      exclusive: true,
    });
    await expectArchiveCode(
      collectStream(exportWorkspaceArchive({ driver: sockSrc, sourceUuid: "u", commit: 1n })),
      "UNSUPPORTED_ENTRY",
    );

    // Sanity check base64url canonical encoder round-trip
    expect(encodeBase64Url(new Uint8Array([0xff, 0x00, 0xab]))).toBe("_wCr");
  });

  test("Round 2: diskfs seals, TreeStage FD revocation, cross-reopen reconcile, followFinalSymlink, and raw non-UTF-8 byte paths", async () => {
    const env = makeInMemoryWorkspaceEnv();
    const ws = await env.catalog.createRecord("r2-diskfs");
    const workspaces = createWorkspacesApi({
      catalog: env.catalog,
      leaseProvider: env.leaseProvider,
      removalBackend: env.removalBackend,
      coordinationChannel: env.coordinationChannel,
    });

    // Session 1: exercise durable sealed replaceFile, replaceContent, replaceSymlink,
    // TreeStage FD revocation + publishTree, followFinalSymlink, and raw non-UTF-8 paths!
    const s1 = await workspaces.open(ws.id);
    const fs1 = s1.filesystem;

    // 1. Sealed replaceFile on diskfs preserves inodeSealed!
    const sFile = await fs1.stageFile({ mode: 0o644 });
    await sFile.write(enc.encode("immutable-diskfs"));
    await sFile.finish();
    await sFile.seal();
    const pubSealed = await fs1.replaceFile("sealed.txt", sFile, {
      operation: "r2-op-sealed",
      exclusive: true,
      durability: "durable",
    });
    expect(pubSealed.receipt.effect).toBe("published");
    await expectErrno(fs1.open("sealed.txt", { access: "write", truncate: true }), Errno.EPERM);

    // 2. Durable replaceContent (in-place CoW re-keying preserving file identity)
    const uFile = await fs1.stageFile();
    await uFile.write(enc.encode("initial-data"));
    await uFile.finish();
    const origPub = await fs1.replaceFile("mutable.txt", uFile, {
      operation: "r2-op-mut-init",
      exclusive: true,
      durability: "durable",
    });
    const rcStage = await fs1.stageFile();
    await rcStage.write(enc.encode("updated-content-payload"));
    await rcStage.finish();
    const rcPub = await fs1.replaceContent("mutable.txt", rcStage, {
      operation: "r2-op-rc",
      ifVersion: origPub.version,
      durability: "durable",
    });
    expect(rcPub.version.file).toBe(origPub.version.file);
    expect(dec.decode((await fs1.readFile("mutable.txt")).bytes)).toBe("updated-content-payload");

    // 3. Durable replaceSymlink + followFinalSymlink: true replacing target while keeping symlink!
    await fs1.replaceSymlink("link-to-mut", "mutable.txt", {
      operation: "r2-op-sym",
      exclusive: true,
      durability: "durable",
    });
    const followedStat = await fs1.stat("link-to-mut", { follow: true });
    const ffStage = await fs1.stageFile();
    await ffStage.write(enc.encode("via-symlink-target"));
    await ffStage.finish();
    await fs1.replaceFile("link-to-mut", ffStage, {
      operation: "r2-op-follow",
      ifVersion: followedStat.version,
      followFinalSymlink: true,
      durability: "durable",
    });
    expect(dec.decode(await fs1.readlink("link-to-mut"))).toBe("mutable.txt");
    expect(dec.decode((await fs1.readFile("mutable.txt")).bytes)).toBe("via-symlink-target");

    // 4. TreeStage.seal() closes pre-opened FDs so post-seal writes fail with EBADF!
    const ts = await fs1.stageTree();
    const badName = new Uint8Array([0x7a, 0xff]);
    const preOpen = await ts.root.open(badName, {
      access: "write",
      create: true,
      exclusive: true,
    });
    await preOpen.write(enc.encode("clean"));
    const sealedTree = await ts.seal();
    await expectErrno(
      Promise.resolve().then(() => preOpen.write(enc.encode("EVIL"))),
      Errno.EBADF,
    );

    // 5. Raw non-UTF-8 byte paths on diskfs: parent dir + replaceFile + publishTree!
    const rawDir = new Uint8Array([0x64, 0xfe]);
    await fs1.mkdir(rawDir);
    const rawFile = new Uint8Array([0x64, 0xfe, 0x2f, 0x66, 0xff]);
    const rawStage = await fs1.stageFile();
    await rawStage.write(enc.encode("raw-bytes-ok"));
    await rawStage.finish();
    await fs1.replaceFile(rawFile, rawStage, {
      operation: "r2-op-raw",
      exclusive: true,
      durability: "durable",
    });
    expect(dec.decode((await fs1.readFile(rawFile)).bytes)).toBe("raw-bytes-ok");

    const rawTreePath = new Uint8Array([0x64, 0xfe, 0x2f, 0x70, 0xee]);
    const treePub = await fs1.publishTree(rawTreePath, sealedTree, {
      operation: "r2-op-tree-pub",
      exclusive: true,
      durability: "durable",
    });
    const rawChildPath = new Uint8Array([0x64, 0xfe, 0x2f, 0x70, 0xee, 0x2f, 0x7a, 0xff]);
    expect(dec.decode((await fs1.readFile(rawChildPath)).bytes)).toBe("clean");
    // Published tree file MUST be sealed on diskfs!
    await expectErrno(fs1.open(rawChildPath, { access: "write", truncate: true }), Errno.EPERM);

    await s1.close();

    // Session 2 (fresh reopen): verify seals persist, reconcile ALL durable ops, and unpublishTree works after reopen!
    const s2 = await workspaces.open(ws.id);
    const fs2 = s2.filesystem;
    await expectErrno(fs2.open("sealed.txt", { access: "write", truncate: true }), Errno.EPERM);
    await expectErrno(fs2.open(rawChildPath, { access: "write", truncate: true }), Errno.EPERM);

    for (const op of [
      "r2-op-sealed",
      "r2-op-rc",
      "r2-op-sym",
      "r2-op-follow",
      "r2-op-raw",
      "r2-op-tree-pub",
    ]) {
      const rec = await fs2.reconcile(op);
      expect(rec.status).toBe("committed");
      if (rec.status === "committed") expect(rec.receipt.effect).toBe("published");
    }

    // unpublishTree MUST work from a fresh reopened handle (persisted treeSealed, not in-memory Set!)
    const retired = await fs2.unpublishTree(rawTreePath, {
      operation: "r2-op-tree-retire",
      ifVersion: treePub.version,
      durability: "durable",
    });
    expect(retired.effect).toBe("detached-tree");
    await expectErrno(fs2.stat(rawTreePath, { follow: false }), Errno.ENOENT);
    await s2.close();

    // Session 3: verify RetirementReceipt survives reopen in reconcile()!
    const s3 = await workspaces.open(ws.id);
    const recRetire = await s3.reconcile("r2-op-tree-retire");
    expect(recRetire.status).toBe("committed");
    if (recRetire.status === "committed") {
      expect(recRetire.receipt.effect).toBe("detached-tree");
    }
    await s3.close();
  });

  test("Round 2: scoped RuntimeView confinement & revocation, mixed mount ordering, diskfs mounts.unmount, and tmpfs raw-byte/reconcile semantics", async () => {
    const env = makeInMemoryWorkspaceEnv();
    const ws = await env.catalog.createRecord("r2-mixed-mount");

    // Verify internal helpers are NOT exported from public/index.ts!
    const publicExports = await import("../vfs/public/index.js");
    expect("PublicRootedHandle" in publicExports).toBe(false);
    expect("getOwnedRootedInternals" in publicExports).toBe(false);

    // Mixed mount ordering: [/ tmpfs, /mnt tmpfs, /mnt/ws diskfs] MUST install in caller order!
    const rt = await createVfsRuntime(
      {
        mounts: [
          { at: "/", type: "tmpfs" },
          { at: "/mnt", type: "tmpfs", createMountPoint: true },
          { at: "/mnt/ws", type: "diskfs", workspace: ws.id, createMountPoint: true },
        ],
      },
      { leaseProvider: env.leaseProvider },
    );
    try {
      const mountPaths = rt.mounts.list().map((m) => dec.decode(m.at));
      expect(mountPaths).toEqual(["/", "/mnt", "/mnt/ws"]);

      const wsRoot = await rt.filesystem.root("/mnt/ws");
      const stg = await wsRoot.stageFile();
      await stg.write(enc.encode("on-disk"));
      await stg.finish();
      await wsRoot.replaceFile("probe.txt", stg, {
        operation: "op-mixed",
        exclusive: true,
        durability: "durable",
      });
      await wsRoot.close();

      // tmpfs reconcile returns unknown/unavailable, and raw non-UTF-8 byte paths work on tmpfs!
      const root = await rt.filesystem.root("/");
      expect(await root.reconcile("any-op")).toEqual({ status: "unknown", reason: "unavailable" });
      const rawDir = new Uint8Array([0x61, 0xff]);
      await root.mkdir(rawDir);
      const rawStage = await root.stageFile();
      await rawStage.write(enc.encode("tmpfs-raw"));
      await rawStage.finish();
      await root.replaceFile(new Uint8Array([0x61, 0xff, 0x2f, 0x62, 0xfe]), rawStage, {
        operation: "op-tmpfs-raw",
        exclusive: true,
        durability: "visible",
      });
      expect(
        dec.decode((await root.readFile(new Uint8Array([0x61, 0xff, 0x2f, 0x62, 0xfe]))).bytes),
      ).toBe("tmpfs-raw");

      // Scoped RuntimeView security:
      // 1. TreeStage.root belongs to a separate staging engine -> createViewPort MUST reject with EBADF!
      const treeStage = await root.stageTree();
      expect(() =>
        rt.createViewPort({ filesystem: { root: treeStage.root, writable: true } }),
      ).toThrow(VfsErrnoError);
      await treeStage.abort();

      // 2. Narrow subdir root confines view, survives rename without following replaced path, and revokes on root.close()!
      const secFd = await root.open("secret.txt", {
        access: "write",
        create: true,
        exclusive: true,
      });
      await secFd.write(enc.encode("top-secret"));
      await secFd.close();
      await root.mkdir("sandbox");
      const subFd = await root.open("sandbox/hello.txt", {
        access: "write",
        create: true,
        exclusive: true,
      });
      await subFd.write(enc.encode("allowed"));
      await subFd.close();

      const narrowRoot = await rt.filesystem.root("/sandbox", { binding: "inode" });
      const port = rt.createViewPort({ filesystem: { root: narrowRoot, writable: true } });
      const view = await connectVfsRuntimeView(port);
      expect(dec.decode((await view.filesystem!.readFile("hello.txt")).bytes)).toBe("allowed");
      await expectErrno(view.filesystem!.stat("../secret.txt"), Errno.ENOENT);

      // Rename /sandbox -> /sandbox-moved and place a decoy /sandbox; view stays bound to original inode!
      await root.rename("sandbox", "sandbox-moved");
      await root.mkdir("sandbox");
      expect(dec.decode((await view.filesystem!.readFile("hello.txt")).bytes)).toBe("allowed");

      // Closing the granted root revokes the view immediately with VfsOwnerLostError!
      await narrowRoot.close();
      await expect(view.filesystem!.readFile("hello.txt")).rejects.toThrow("revoked");
      view.disconnect();

      // mounts.unmount() on diskfs syncs & releases the lease cleanly, and dispose() succeeds!
      const diskMount = rt.mounts.list().find((m) => dec.decode(m.at) === "/mnt/ws")!;
      expect(env.leased.has(ws.id)).toBe(true);
      await rt.mounts.unmount(diskMount.id);
      expect(env.leased.has(ws.id)).toBe(false);

      await root.close();
    } finally {
      await rt.dispose();
    }
    expect(env.leased.size).toBe(0);
  });

  test("Round 2: export backpressure & lease release, default diskfs import seals/spill/cleanup, stalled abort, strict JSON/metadata, and wait signal", async () => {
    const env = makeInMemoryWorkspaceEnv();
    const workspaces = createWorkspacesApi({
      catalog: env.catalog,
      leaseProvider: env.leaseProvider,
      removalBackend: env.removalBackend,
      coordinationChannel: env.coordinationChannel,
    });

    // 1. Export failing on invalid limits releases workspace lease cleanly!
    const ws1 = await workspaces.create({ name: "export-fail" });
    await expectArchiveCode(
      collectStream(workspaces.export(ws1.id, { limits: { maxEntries: 0 } })),
      "LIMIT_EXCEEDED",
    );
    expect(env.leased.has(ws1.id)).toBe(false);
    const reopenAfterFail = await workspaces.open(ws1.id);
    await reopenAfterFail.close();

    // 2. Pull-driven export backpressure: reading 1 chunk MUST NOT read all pages of a 512 KiB file!
    const bpDriver = new TmpfsDriver();
    const created = await bpDriver.apply(ROOT_CALLER, {
      kind: "create",
      parent: bpDriver.rootInode,
      name: enc.encode("big.bin"),
      nodeKind: "file",
      mode: 0o644,
      uid: 0,
      gid: 0,
      exclusive: true,
    });
    await bpDriver.apply(ROOT_CALLER, {
      kind: "write",
      inode: created.inode!.ino,
      offset: 0n,
      bytes: new Uint8Array(512 * 1024).fill(0x5a),
      append: false,
    });
    let readPagesCalls = 0;
    const origReadPages = bpDriver.readPages.bind(bpDriver);
    bpDriver.readPages = async (rev, start, count) => {
      readPagesCalls++;
      return origReadPages(rev, start, count);
    };
    const bpStream = exportWorkspaceArchive({ driver: bpDriver, sourceUuid: "bp", commit: 1n });
    const bpReader = bpStream.getReader();
    const firstChunk = await bpReader.read();
    expect(firstChunk.done).toBe(false);
    expect(readPagesCalls).toBeLessThanOrEqual(2);
    await bpReader.cancel();

    // 3. Default diskfs workspaces.import preserves treeSealed, inodeSealed, historical ctimeNs, and root uid/gid!
    const srcDriver = new TmpfsDriver();
    const histTime = 1_700_000_000_123_456n;
    srcDriver.restoreArchiveMetadata(srcDriver.rootInode, {
      mode: 0o755,
      uid: 42,
      gid: 99,
      atimeNs: histTime,
      mtimeNs: histTime,
      ctimeNs: histTime,
      inodeSeal: false,
      treeSeal: false,
    });
    const dirRes = await srcDriver.apply(ROOT_CALLER, {
      kind: "create",
      parent: srcDriver.rootInode,
      name: enc.encode("sealed-dir"),
      nodeKind: "directory",
      mode: 0o755,
      uid: 42,
      gid: 99,
      exclusive: true,
    });
    const fileRes = await srcDriver.apply(ROOT_CALLER, {
      kind: "create",
      parent: dirRes.inode!.ino,
      name: enc.encode("item.txt"),
      nodeKind: "file",
      mode: 0o644,
      uid: 42,
      gid: 99,
      exclusive: true,
    });
    await srcDriver.apply(ROOT_CALLER, {
      kind: "write",
      inode: fileRes.inode!.ino,
      offset: 0n,
      bytes: enc.encode("sealed-archive-payload"),
      append: false,
    });
    srcDriver.restoreArchiveMetadata(fileRes.inode!.ino, {
      mode: 0o644,
      uid: 42,
      gid: 99,
      atimeNs: histTime,
      mtimeNs: histTime,
      ctimeNs: histTime,
      inodeSeal: true,
      treeSeal: false,
    });
    srcDriver.restoreArchiveMetadata(dirRes.inode!.ino, {
      mode: 0o755,
      uid: 42,
      gid: 99,
      atimeNs: histTime,
      mtimeNs: histTime,
      ctimeNs: histTime,
      inodeSeal: true,
      treeSeal: true,
    });

    const archiveBytes = await collectStream(
      exportWorkspaceArchive({ driver: srcDriver, sourceUuid: "src-seal", commit: 5n }),
    );
    const imported = await workspaces.import(streamFromBytes(archiveBytes, 256), {
      name: "imported-diskfs",
    });
    const impSess = await workspaces.open(imported.id);
    const rootSt = await impSess.filesystem.stat(".");
    expect(rootSt.uid).toBe(42);
    expect(rootSt.gid).toBe(99);
    const dirSt = await impSess.filesystem.stat("sealed-dir");
    expect(dirSt.ctimeNs).toBe(histTime);
    // Sealed directory rejects creating or unlinking children (treeSealed === true)!
    await expectErrno(impSess.filesystem.mkdir("sealed-dir/blocked"), Errno.EPERM);
    await expectErrno(impSess.filesystem.unlink("sealed-dir/item.txt"), Errno.EPERM);
    const fileSt = await impSess.filesystem.stat("sealed-dir/item.txt");
    expect(fileSt.ctimeNs).toBe(histTime);
    // Sealed file rejects content writes and metadata mutations (inodeSealed === true)!
    await expectErrno(impSess.filesystem.chmod("sealed-dir/item.txt", 0o600), Errno.EPERM);
    await expectErrno(
      impSess.filesystem.open("sealed-dir/item.txt", { access: "write", truncate: true }),
      Errno.EPERM,
    );
    await impSess.close();

    // 4. Real DriverFileSpillBacking spills evicted 4 KiB pages to an unlinked temp file on diskfs!
    const spillDisk = new FaultingMemoryDisk();
    const spillDriver = await DiskfsDriver.open(spillDisk, {
      formatIfEmpty: true,
      volumeId: "spill-vol",
    });
    const inodeSpill = new DriverFileSpillBacking(spillDriver);
    const metaSpill = new DriverFileSpillBacking(spillDriver);
    const manySrc = new TmpfsDriver();
    for (let i = 0; i < 600; i++) {
      await manySrc.apply(ROOT_CALLER, {
        kind: "create",
        parent: manySrc.rootInode,
        name: enc.encode(`f-${i}`),
        nodeKind: "file",
        mode: 0o644,
        uid: 0,
        gid: 0,
        exclusive: true,
      });
    }
    const manyBytes = await collectStream(
      exportWorkspaceArchive({ driver: manySrc, sourceUuid: "many", commit: 1n }),
    );
    await importWorkspaceArchive(
      streamFromBytes(manyBytes, 4096),
      {
        driver: spillDriver,
        commitDurable: async () => {
          const r = await spillDriver.sync(0n);
          return r.kind === "durable"
            ? r
            : { kind: "durable", volume: spillDriver.volumeId, commit: 1n, throughMutation: 1n };
        },
        abortCleanup: async () => {},
      },
      {
        inodeMapBacking: inodeSpill,
        metadataLogBacking: metaSpill,
        maxInodeMapPages: 2,
      },
    );
    expect(inodeSpill.evictions).toBeGreaterThan(0);
    expect(metaSpill.evictions).toBeGreaterThan(0);
    expect(metaSpill.reloads).toBeGreaterThan(0);
    // Unlinked spill file MUST NOT leave any visible entry in the target root directory!
    let visibleCount = 0;
    let cur: { afterName?: Uint8Array } = {};
    while (true) {
      const dirPage = await spillDriver.readDirectory(ROOT_CALLER, spillDriver.rootInode, cur, 256);
      visibleCount += dirPage.entries.length;
      if (dirPage.done || !dirPage.nextCursor) break;
      cur = dirPage.nextCursor;
    }
    expect(visibleCount).toBe(600);
    await spillDriver.release();

    // 5. Failed workspaces.import cleans up draft catalog + tombstones draft volume without leaking leases!
    await expectArchiveCode(
      workspaces.import(streamFromBytes(enc.encode("NOT-AN-ARCHIVE")), { name: "bad-draft" }),
      "INVALID_MAGIC",
    );
    expect(env.drafts.size).toBe(0);
    expect(env.leased.size).toBe(0);

    // 6. Stalled import stream aborts promptly when AbortSignal fires!
    const makeTmpTarget = () => {
      const driver = new TmpfsDriver();
      return {
        driver,
        commitDurable: async (): Promise<CommitReceipt> => ({
          kind: "durable",
          volume: driver.volumeId,
          commit: 1n,
          throughMutation: 1n,
        }),
        abortCleanup: async () => {},
      };
    };
    const stallAc = new AbortController();
    const stalledStream = new ReadableStream<Uint8Array>({
      pull() {
        return new Promise<void>(() => {
          // Intentionally never resolves until cancelled/aborted
        });
      },
    });
    setTimeout(() => stallAc.abort(), 20);
    await expectArchiveCode(
      importWorkspaceArchive(stalledStream, makeTmpTarget(), {
        signal: stallAc.signal,
      }),
      "ABORTED",
    );

    // 7. Strict JSON parser & metadata validation:
    // key escape \u0066ormat, invalid escape \x (ArchiveError, NOT SyntaxError), lone surrogate,
    // mode > 0o7777, and root treeSeal && !inodeSeal!
    const runRaw = (rawBytes: Uint8Array) =>
      importWorkspaceArchive(streamFromBytes(rawBytes, 64), makeTmpTarget());
    const wrapOneFrame = (kind: Parameters<typeof encodeFrame>[0], jsonStr: string) => {
      const f = encodeFrame(kind, enc.encode(jsonStr));
      return buildArchiveBytes([f], { entries: 0n, inodes: 0n, logicalBytes: 0n, storedBytes: 0n });
    };
    await expectArchiveCode(
      runRaw(
        wrapOneFrame(
          ArchiveFrameKind.MANIFEST,
          `{"\\u0066ormat":"${ARCHIVE_FORMAT_V1}","sourceUuid":"u","features":0,"commit":"1"}`,
        ),
      ),
      "INVALID_CONTROL",
    );
    await expectArchiveCode(
      runRaw(
        wrapOneFrame(
          ArchiveFrameKind.MANIFEST,
          `{"format":"${ARCHIVE_FORMAT_V1}","sourceUuid":"\\x","features":0,"commit":"1"}`,
        ),
      ),
      "INVALID_CONTROL",
    );
    await expectArchiveCode(
      runRaw(
        wrapOneFrame(
          ArchiveFrameKind.MANIFEST,
          `{"format":"${ARCHIVE_FORMAT_V1}","sourceUuid":"\\ud800","features":0,"commit":"1"}`,
        ),
      ),
      "INVALID_CONTROL",
    );

    const goodManifest = encodeManifestFrame({
      format: ARCHIVE_FORMAT_V1,
      sourceUuid: "u",
      features: 0,
      commit: 1n,
    });
    const badModeRoot = encodeFrame(
      ArchiveFrameKind.DIRECTORY,
      enc.encode(
        `{"inodeId":"1","parentId":"0","name":"","metadata":{"mode":4096,"uid":0,"gid":0,"atimeNs":"0","mtimeNs":"0","ctimeNs":"0","inodeSeal":false,"treeSeal":false}}`,
      ),
    );
    await expectArchiveCode(
      runRaw(
        buildArchiveBytes([goodManifest, badModeRoot], {
          entries: 1n,
          inodes: 1n,
          logicalBytes: 0n,
          storedBytes: 0n,
        }),
      ),
      "INVALID_CONTROL",
    );

    const badSealRoot = encodeDirectoryFrame({
      inodeId: 1n,
      parentId: 0n,
      name: new Uint8Array(0),
      metadata: {
        mode: 0o755,
        uid: 0,
        gid: 0,
        atimeNs: 0n,
        mtimeNs: 0n,
        ctimeNs: 0n,
        inodeSeal: false,
        treeSeal: true,
      },
    });
    await expectArchiveCode(
      runRaw(
        buildArchiveBytes([goodManifest, badSealRoot], {
          entries: 1n,
          inodes: 1n,
          logicalBytes: 0n,
          storedBytes: 0n,
        }),
      ),
      "INVALID_SEAL",
    );

    // 8. open({ onBusy: "wait", signal }) honors AbortSignal while waiting for a pending lease!
    const waitWorkspaces = createWorkspacesApi({
      catalog: env.catalog,
      leaseProvider: {
        acquire(volumeId, opts) {
          if (!opts.tryOnly && env.leased.has(volumeId)) {
            return new Promise(() => {
              // Simulates Web Locks waiting on a held lease
            });
          }
          return env.leaseProvider.acquire(volumeId, opts);
        },
      },
      removalBackend: env.removalBackend,
      coordinationChannel: env.coordinationChannel,
    });
    const holder = await waitWorkspaces.open(ws1.id);
    const waitAc = new AbortController();
    setTimeout(() => waitAc.abort(), 20);
    await expectErrno(
      waitWorkspaces.open(ws1.id, { onBusy: "wait", signal: waitAc.signal }),
      Errno.EINTR,
    );
    await holder.close();
  });

  test("Round 2/3: mixed and symlinked mount teardown releases all leases on dispose and boot failure", async () => {
    const env = makeInMemoryWorkspaceEnv();
    for (const id of ["outer", "nested"]) {
      env.disks.set(id, new FaultingMemoryDisk());
    }

    // Seed a short symlink `/b -> /long-tmpfs-bridge-path` on `outer` so nested mount path `/b/n` is shorter than its parent!
    const rtSeed = await createVfsRuntime(
      { mounts: [{ type: "diskfs", workspace: "outer", at: "/" }] },
      { leaseProvider: env.leaseProvider },
    );
    try {
      const r = await rtSeed.filesystem.root("/");
      await r.replaceSymlink("b", "long-tmpfs-bridge-path", {
        operation: "seed-b",
        exclusive: true,
        durability: "durable",
      });
      await r.close();
    } finally {
      await rtSeed.dispose();
    }

    // Reverse attachment order unmounts `/b/n` before `/long-tmpfs-bridge-path` before `/`!
    const rtMixed = await createVfsRuntime(
      {
        mounts: [
          { type: "diskfs", workspace: "outer", at: "/" },
          { type: "tmpfs", at: "/long-tmpfs-bridge-path", createMountPoint: true },
          { type: "diskfs", workspace: "nested", at: "/b/n", createMountPoint: true },
        ],
      },
      { leaseProvider: env.leaseProvider },
    );
    expect(env.leased.has("outer")).toBe(true);
    expect(env.leased.has("nested")).toBe(true);
    await rtMixed.dispose();
    expect(env.leased.size).toBe(0);

    await expectErrno(
      createVfsRuntime(
        {
          mounts: [
            { type: "diskfs", workspace: "outer", at: "/" },
            { type: "tmpfs", at: "/long-tmpfs-bridge-path", createMountPoint: true },
            { type: "diskfs", workspace: "nested", at: "/b/n", createMountPoint: true },
            { type: "tmpfs", at: "/no-such-parent/fail" },
          ],
        },
        { leaseProvider: env.leaseProvider },
      ),
      Errno.ENOENT,
    );
    expect(env.leased.size).toBe(0);
  });

  test("Round 2/3: stacked diskfs reconcile targets exact volume and unmounted volume returns unavailable", async () => {
    const env = makeInMemoryWorkspaceEnv();
    for (const id of ["vol-a", "vol-b"]) {
      env.disks.set(id, new FaultingMemoryDisk());
    }
    const rtStack = await createVfsRuntime(
      {
        mounts: [
          { type: "tmpfs", at: "/" },
          { type: "diskfs", workspace: "vol-a", at: "/ws", createMountPoint: true },
        ],
      },
      { leaseProvider: env.leaseProvider },
    );
    try {
      const mB = await rtStack.mounts.mount({ type: "diskfs", workspace: "vol-b", at: "/ws" });
      const bRoot = await rtStack.filesystem.root("/ws");
      const stB = await bRoot.stageFile();
      await stB.write(enc.encode("from-b"));
      await stB.finish();
      await bRoot.replaceFile("b.txt", stB, {
        operation: "only-b",
        exclusive: true,
        durability: "visible",
      });
      await bRoot.sync();
      await bRoot.close();
      const recA = await rtStack.filesystem.reconcile("vol-a", "only-b");
      expect(recA.status).toBe("not-committed");
      const recB = await rtStack.filesystem.reconcile("vol-b", "only-b");
      expect(recB.status).toBe("committed");
      if (recB.status === "committed") expect(recB.receipt.volume).toBe("vol-b");

      // After final unmount of vol-b, uncached reconcile must return unknown/unavailable (never EIO)!
      await rtStack.mounts.unmount(mB.id);
      const afterUnmount = await rtStack.filesystem.reconcile("vol-b", "only-b");
      expect(afterUnmount).toEqual({ status: "unknown", reason: "unavailable" });
    } finally {
      await rtStack.dispose();
    }
  });

  test("Round 2: concurrent tmpfs publications sharing one FileStage allow at most one winner", async () => {
    const rtTmp = await createVfsRuntime({ mounts: [{ type: "tmpfs", at: "/" }] });
    try {
      const root = await rtTmp.filesystem.root("/");
      const stage = await root.stageFile();
      await stage.write(enc.encode("content"));
      await stage.finish();
      const outcomes = await Promise.allSettled([
        root.replaceFile("first", stage, {
          operation: "c1",
          exclusive: true,
          durability: "visible",
        }),
        root.replaceFile("second", stage, {
          operation: "c2",
          exclusive: true,
          durability: "visible",
        }),
      ]);
      const fulfilled = outcomes.filter((o) => o.status === "fulfilled");
      const rejected = outcomes.filter((o) => o.status === "rejected");
      expect(fulfilled.length).toBe(1);
      expect(rejected.length).toBe(1);
      expect((rejected[0]!.reason as VfsErrnoError).errno).toBe(Errno.EINVAL);
      await root.close();
    } finally {
      await rtTmp.dispose();
    }
  });

  test("Round 2/3: diskfs opId boundary conflicts, exact replay after overwrite without duplicate watch events, and 40-link deep chain receipt", async () => {
    const env = makeInMemoryWorkspaceEnv();
    const longVolId = "v".repeat(120);
    for (const id of ["receipt", longVolId]) {
      env.disks.set(id, new FaultingMemoryDisk());
    }

    const rtDisk = await createVfsRuntime(
      {
        mounts: [
          { type: "tmpfs", at: "/" },
          { type: "diskfs", workspace: "receipt", at: "/data", createMountPoint: true },
        ],
      },
      { leaseProvider: env.leaseProvider },
    );
    let aliasOpVersionEntry = "";
    try {
      const root = await rtDisk.filesystem.root("/data");
      const initStage = await root.stageFile();
      await initStage.write(enc.encode("seed"));
      await initStage.finish();
      await root.replaceFile("file", initStage, {
        operation: "seed-op",
        exclusive: true,
        durability: "durable",
      });
      const sym1 = await root.replaceSymlink("a", "bc", {
        operation: "sym-boundary",
        exclusive: true,
        durability: "durable",
      });
      // Boundary ambiguity check: ("ab", "c") MUST conflict with ("a", "bc") under same opId!
      await expectErrno(
        root.replaceSymlink("ab", "c", {
          operation: "sym-boundary",
          exclusive: true,
          durability: "durable",
        }),
        Errno.EINVAL,
      );

      // Overwrite "a" with a later op, then replay exact "sym-boundary" -> must return original commit with 0 watch events!
      await root.replaceSymlink("a", "later-target", {
        operation: "sym-later",
        durability: "durable",
      });
      const watchAc = new AbortController();
      const watchEvents: number[] = [];
      const watchLoop = (async () => {
        try {
          for await (const batch of root.watch({ recursive: true, signal: watchAc.signal })) {
            watchEvents.push(batch.kind === "changes" ? batch.changes.length : 1);
          }
        } catch {
          // aborted
        }
      })();
      await Bun.sleep(10);
      const symReplay = await root.replaceSymlink("a", "bc", {
        operation: "sym-boundary",
        exclusive: true,
        durability: "durable",
      });
      expect(symReplay.receipt.commit).toBe(sym1.receipt.commit);
      expect(symReplay.version.entry).toBe(sym1.version.entry);
      await Bun.sleep(10);
      watchAc.abort();
      await watchLoop;
      expect(watchEvents.length).toBe(0);

      // Publish content via symlink alias -> durable receipt preserves symlink chain after reopen!
      await root.replaceSymlink("alias", "file", {
        operation: "sym-op",
        exclusive: true,
        durability: "durable",
      });
      const s1 = await root.stageFile();
      await s1.write(enc.encode("first"));
      await s1.finish();
      const pub1 = await root.replaceContent("alias", s1, {
        operation: "update",
        durability: "durable",
      });
      aliasOpVersionEntry = pub1.version.entry;
      expect(aliasOpVersionEntry).toContain(">");

      // Reusing opId "update" with DIFFERENT payload MUST fail EINVAL without mutating!
      const s2 = await root.stageFile();
      await s2.write(enc.encode("second"));
      await s2.finish();
      await expectErrno(
        root.replaceContent("alias", s2, {
          operation: "update",
          durability: "durable",
        }),
        Errno.EINVAL,
      );
      await s2.abort();

      // Exact replay of "update" even after "file" was replaced by a newer op must replay original commit!
      const sNew = await root.stageFile();
      await sNew.write(enc.encode("replaced-file"));
      await sNew.finish();
      await root.replaceFile("file", sNew, {
        operation: "replace-file-later",
        durability: "durable",
      });
      const sReplay = await root.stageFile();
      await sReplay.write(enc.encode("first"));
      await sReplay.finish();
      const pubReplay = await root.replaceContent("alias", sReplay, {
        operation: "update",
        durability: "durable",
      });
      expect(pubReplay.receipt.commit).toBe(pub1.receipt.commit);
      expect(pubReplay.version.entry).toBe(pub1.version.entry);
      await root.close();
    } finally {
      await rtDisk.dispose();
    }

    // Reopen diskfs volume -> reconcile("update") returns exact symlink-chained entryVersion!
    const rtDisk2 = await createVfsRuntime(
      {
        mounts: [
          { type: "tmpfs", at: "/" },
          { type: "diskfs", workspace: "receipt", at: "/data", createMountPoint: true },
        ],
      },
      { leaseProvider: env.leaseProvider },
    );
    try {
      const root2 = await rtDisk2.filesystem.root("/data");
      const rec = await root2.reconcile("update");
      expect(rec.status).toBe("committed");
      if (rec.status !== "committed") throw new Error("expected committed");
      expect(rec.receipt.effect).toBe("published");
      if (rec.receipt.effect !== "published") throw new Error("expected published");
      expect(rec.receipt.version.entry).toBe(aliasOpVersionEntry);

      // Using a live stat version through "alias" as ifVersion succeeds cleanly!
      const curStat = await root2.stat("alias");
      const s3 = await root2.stageFile();
      await s3.write(enc.encode("third"));
      await s3.finish();
      const pub3 = await root2.replaceContent("alias", s3, {
        operation: "update-3",
        ifVersion: curStat.version,
        durability: "durable",
      });
      expect(pub3.version.entry).toContain(">");
      await root2.close();
    } finally {
      await rtDisk2.dispose();
    }

    // Deep 40-link symlink chain with 120-char volume ID persists and reconciles without exceeding 4 KiB page limit,
    // AND a visible op retried with durable durability commits to disk and survives reopen!
    const rtDeep = await createVfsRuntime(
      {
        mounts: [
          { type: "tmpfs", at: "/" },
          { type: "diskfs", workspace: longVolId, at: "/deep", createMountPoint: true },
        ],
      },
      { leaseProvider: env.leaseProvider },
    );
    let deepVersionEntry = "";
    try {
      const root = await rtDeep.filesystem.root("/deep");
      const st = await root.stageFile();
      await st.write(enc.encode("deep-v1"));
      await st.finish();
      await root.replaceFile("target", st, {
        operation: "deep-seed",
        exclusive: true,
        durability: "durable",
      });
      let prev = "target";
      for (let i = 1; i <= 40; i++) {
        const name = `l${i}`;
        await root.replaceSymlink(name, prev, {
          operation: `deep-sym-${i}`,
          exclusive: true,
          durability: "visible",
        });
        prev = name;
      }
      const deepStat = await root.stat("l40");
      expect(deepStat.version.entry).toContain(">chain:");
      const st2 = await root.stageFile();
      await st2.write(enc.encode("deep-v2"));
      await st2.finish();
      const pubDeep = await root.replaceContent("l40", st2, {
        operation: "deep-content",
        ifVersion: deepStat.version,
        durability: "durable",
      });
      deepVersionEntry = pubDeep.version.entry;
      expect(deepVersionEntry).toContain(">chain:");

      // Publish symlink + content with visible durability, then retry each with durable durability -> must flush to disk!
      await root.replaceSymlink("vis-sym", "target", {
        operation: "vis-to-dur-sym",
        exclusive: true,
        durability: "visible",
      });
      const durSym = await root.replaceSymlink("vis-sym", "target", {
        operation: "vis-to-dur-sym",
        exclusive: true,
        durability: "durable",
      });
      expect(durSym.receipt.kind).toBe("durable");
      // Snapshot raw disk IMMEDIATELY after symlink retry (before any subsequent commit!)
      const symCrashDriver = await DiskfsDriver.open(env.disks.get(longVolId)!.cloneAfterCrash(), {
        readOnly: true,
        volumeId: longVolId,
      });
      expect(await symCrashDriver.reconcile("vis-to-dur-sym", new Uint8Array(0))).toBeDefined();
      await symCrashDriver.release();

      const stVis1 = await root.stageFile();
      await stVis1.write(enc.encode("vis-payload"));
      await stVis1.finish();
      const visContent = await root.replaceContent("target", stVis1, {
        operation: "vis-to-dur-content",
        durability: "visible",
      });
      // Interleave another visible op before durable retry to verify mutation number matches persisted receipt!
      await root.replaceSymlink("interleaved-vis", "target", {
        operation: "vis-interleaved",
        exclusive: true,
        durability: "visible",
      });
      const stVis2 = await root.stageFile();
      await stVis2.write(enc.encode("vis-payload"));
      await stVis2.finish();
      const durContent = await root.replaceContent("target", stVis2, {
        operation: "vis-to-dur-content",
        durability: "durable",
      });
      expect(durContent.receipt.kind).toBe("durable");
      expect(durContent.mutation).toBe(visContent.mutation);
      expect(durContent.receipt.throughMutation).toBe(visContent.mutation);
      const crashDriver = await DiskfsDriver.open(env.disks.get(longVolId)!.cloneAfterCrash(), {
        readOnly: true,
        volumeId: longVolId,
      });
      expect(await crashDriver.reconcile("vis-to-dur-content", new Uint8Array(0))).toBeDefined();
      await crashDriver.release();
      await root.close();
    } finally {
      await rtDeep.dispose();
    }

    // Reopen longVolId after simulated crash (dispose clones crash image) and verify ALL three receipts persisted!
    const rtDeep2 = await createVfsRuntime(
      {
        mounts: [
          { type: "tmpfs", at: "/" },
          { type: "diskfs", workspace: longVolId, at: "/deep", createMountPoint: true },
        ],
      },
      { leaseProvider: env.leaseProvider },
    );
    try {
      const root2 = await rtDeep2.filesystem.root("/deep");
      const recDeep = await root2.reconcile("deep-content");
      expect(recDeep.status).toBe("committed");
      if (recDeep.status !== "committed" || recDeep.receipt.effect !== "published") {
        throw new Error("expected committed published deep-content receipt");
      }
      expect(recDeep.receipt.version.entry).toBe(deepVersionEntry);

      const recSym = await root2.reconcile("vis-to-dur-sym");
      expect(recSym.status).toBe("committed");
      const recContent = await root2.reconcile("vis-to-dur-content");
      expect(recContent.status).toBe("committed");
      await root2.close();
    } finally {
      await rtDeep2.dispose();
    }
  });

  test("Round 2: tmpfs publishTree preserves hardlinks and sparse holes within budget, and WAFDA001 accepts surrogate pairs", async () => {
    const rtSparse = await createVfsRuntime({
      mounts: [{ type: "tmpfs", at: "/" }],
      filesystemBudget: { tmpfsBytes: 64 * 1024 },
    });
    try {
      const root = await rtSparse.filesystem.root("/");
      const tree = await root.stageTree();
      const f = await tree.root.open("a.bin", { access: "write", create: true, exclusive: true });
      await f.write(enc.encode("linked"));
      await f.close();
      await tree.root.link("a.bin", "b.bin");
      const sparse = await tree.root.open("sparse.bin", {
        access: "write",
        create: true,
        exclusive: true,
      });
      await sparse.truncate(128n * 1024n);
      await sparse.close();
      const sealed = await tree.seal();
      await root.publishTree("pub", sealed, {
        operation: "pub-tmpfs",
        exclusive: true,
        durability: "visible",
      });
      const stA = await root.stat("pub/a.bin");
      const stB = await root.stat("pub/b.bin");
      expect(stA.version.file).toBe(stB.version.file);
      expect(stA.nlink).toBe(2n);
      const stSparse = await root.stat("pub/sparse.bin");
      expect(stSparse.size).toBe(128n * 1024n);
      await root.close();
    } finally {
      await rtSparse.dispose();
    }

    const emptySrc = new TmpfsDriver({ budget: new TmpfsBudget(1024 * 1024) });
    const emojiArchive = await collectStream(
      exportWorkspaceArchive({ driver: emptySrc, sourceUuid: "workspace-🙂", commit: 1n }),
    );
    const emojiDst = new TmpfsDriver({ budget: new TmpfsBudget(1024 * 1024) });
    const emojiReport = await importWorkspaceArchive(streamFromBytes(emojiArchive), {
      driver: emojiDst,
      commitDurable: async () => ({
        kind: "durable",
        volume: emojiDst.volumeId,
        commit: 1n,
        throughMutation: 1n,
      }),
      abortCleanup: async () => {},
    });
    expect(emojiReport.manifest.sourceUuid).toBe("workspace-🙂");
    await emptySrc.release();
    await emojiDst.release();
  });
});
