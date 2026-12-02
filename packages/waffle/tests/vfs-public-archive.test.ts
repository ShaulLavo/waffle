import { describe, expect, test } from "bun:test";
import {
  ARCHIVE_FORMAT_V1,
  ARCHIVE_MAGIC,
  type ArchiveErrorCode,
  ArchiveError,
  ArchiveFrameKind,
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
});
