import { describe, expect, test } from "bun:test";
import {
  ARCHIVE_FORMAT_V1,
  ARCHIVE_MAGIC,
  ArchiveError,
  ArchiveFrameKind,
  bytesToHexLower,
  encodeBase64Url,
  encodeDirectoryFrame,
  encodeEndFrame,
  encodeFileEndFrame,
  encodeFileFrame,
  encodeFrame,
  encodeManifestFrame,
  type ArchiveErrorCode,
  type ArchiveMetadata,
} from "../vfs/archive/format.js";
import { Sha256Hasher } from "../vfs/diskfs/crc32.js";
import { CorruptDiskError, MAX_EXTENT_ID } from "../vfs/diskfs/format.js";
import { decodeEpochControl, nextOwnerEpoch } from "../vfs/diskfs/idb-disk.js";
import {
  DISKFS_OPFS_META,
  DISKFS_OPFS_ROOT,
  isDiskfsOpfsExtentName,
  opfsExtentFileName,
} from "../vfs/diskfs/opfs-layout.js";
import { hasDiskfsOpfsVolume } from "../vfs/diskfs/opfs-probe.js";
import { Errno, VfsErrnoError } from "../vfs/errno.js";
import {
  legacyOpfsDirectoryName,
  rejectLegacyIndexedDbWorkspace,
  rejectLegacyOpfsWorkspace,
  type ProbeDatabaseFactory,
  type ProbeDirectory,
  type ProbeEntry,
} from "../vfs/worker/legacy-format.js";
import { formatErrorResponse } from "../vfs/worker/page-replies.js";
import { UnsupportedFormatError } from "../vfs/worker/protocol.js";
import { memoryWorkspaces } from "./fixtures/workspace-memory.js";

const encoder = new TextEncoder();

async function rejection(work: Promise<unknown>): Promise<unknown> {
  return work.then(
    () => {
      throw new Error("Expected rejection");
    },
    (error: unknown) => error,
  );
}

function expectUnsupported(error: unknown): void {
  expect(error).toBeInstanceOf(UnsupportedFormatError);
  expect((error as UnsupportedFormatError).code).toBe("UNSUPPORTED_FORMAT");
}

test("worker replies distinguish unsupported disk formats from corrupt disks", () => {
  const unsupported = new CorruptDiskError("UNSUPPORTED_FORMAT", "Unsupported diskfs version");
  expect(formatErrorResponse(1, unsupported)).toEqual({
    id: 1,
    ok: false,
    code: "UNSUPPORTED_FORMAT",
    message: unsupported.message,
  });

  const corrupt = new CorruptDiskError("CORRUPT_DISK", "Invalid superblock");
  expect(formatErrorResponse(2, corrupt)).toEqual({
    id: 2,
    ok: false,
    errno: Errno.EIO,
    message: corrupt.message,
  });
});

function controlReply(record: unknown): ReturnType<typeof formatErrorResponse> {
  try {
    decodeEpochControl(record);
  } catch (error) {
    return formatErrorResponse(1, error);
  }
  throw new Error("control record was accepted");
}

describe("IndexedDB control schema reaches the page as UNSUPPORTED_FORMAT only when well formed", () => {
  test.each([
    ["missing schema", { epoch: 1 }, "Malformed IndexedDB adapter control schema: undefined"],
    [
      "non-numeric schema",
      { schema: "1", epoch: 1 },
      "Malformed IndexedDB adapter control schema: 1",
    ],
    [
      "fractional schema",
      { schema: 1.5, epoch: 1 },
      "Malformed IndexedDB adapter control schema: 1.5",
    ],
    [
      "non-positive schema",
      { schema: 0, epoch: 1 },
      "Malformed IndexedDB adapter control schema: 0",
    ],
    ["non-object record", 7, "IndexedDB adapter control record is malformed"],
    ["missing epoch", { schema: 1 }, "Malformed IndexedDB adapter ownership epoch: undefined"],
    [
      "future schema without an epoch",
      { schema: 2 },
      "Malformed IndexedDB adapter ownership epoch: undefined",
    ],
    [
      "future schema with an infinite epoch",
      { schema: 2, epoch: Infinity },
      "Malformed IndexedDB adapter ownership epoch: Infinity",
    ],
    [
      "schema object whose conversion throws",
      { schema: { toString: 1 }, epoch: 1 },
      "Malformed IndexedDB adapter control schema: an object",
    ],
    [
      "array holding the record's fields",
      Object.assign([], { schema: 2, epoch: 1 }),
      "IndexedDB adapter control record is malformed",
    ],
    [
      "record whose fields are inherited",
      Object.create({ schema: 2, epoch: 1 }) as object,
      "IndexedDB adapter control record is malformed",
    ],
    [
      "null-prototype record without an own schema",
      Object.assign(Object.create(null) as object, { epoch: 1 }),
      "Malformed IndexedDB adapter control schema: undefined",
    ],
    [
      "epoch object whose conversion throws",
      { schema: 1, epoch: { toString: 1 } },
      "Malformed IndexedDB adapter ownership epoch: an object",
    ],
  ])("%s is a corrupt disk (EIO)", (_label, record, message) => {
    expect(controlReply(record)).toEqual({ id: 1, ok: false, errno: Errno.EIO, message });
  });

  test("a future schema is UNSUPPORTED_FORMAT", () => {
    expect(controlReply({ schema: 2, epoch: 1 })).toEqual({
      id: 1,
      ok: false,
      code: "UNSUPPORTED_FORMAT",
      message: "Unknown IndexedDB adapter control schema: 2",
    });
  });

  test("only an absent key starts a new volume, and the last safe epoch cannot advance", () => {
    expect(nextOwnerEpoch(undefined)).toBe(1);
    expect(nextOwnerEpoch({ value: { schema: 1, epoch: 41 } })).toBe(42);
    expect(() => nextOwnerEpoch({ value: { schema: 1, epoch: Number.MAX_SAFE_INTEGER } })).toThrow(
      "IndexedDB adapter ownership epoch is exhausted",
    );
  });

  test("a stored undefined control value is a corrupt disk (EIO), never a new volume", () => {
    expect(controlReply(undefined)).toEqual({
      id: 1,
      ok: false,
      errno: Errno.EIO,
      message: "IndexedDB adapter control record is malformed",
    });
    expect(() => nextOwnerEpoch({ value: undefined })).toThrow(
      "IndexedDB adapter control record is malformed",
    );
  });

  test("an exhausted epoch is a corrupt disk (EIO) even under a future schema", () => {
    expect(controlReply({ schema: 2, epoch: Number.MAX_SAFE_INTEGER })).toEqual({
      id: 1,
      ok: false,
      errno: Errno.EIO,
      message: "IndexedDB adapter ownership epoch is exhausted",
    });
  });

  test("the current schema decodes", () => {
    expect(decodeEpochControl({ schema: 1, epoch: 3 })).toEqual({ schema: 1, epoch: 3 });
  });
});

/* ---- Read-only fakes of the browser storage the legacy probe inspects. ---- */

class FakeDirectory implements ProbeDirectory {
  readonly children = new Map<string, FakeDirectory | Uint8Array>();

  directory(name: string): FakeDirectory {
    const existing = this.children.get(name);
    if (existing instanceof FakeDirectory) return existing;
    const created = new FakeDirectory();
    this.children.set(name, created);
    return created;
  }

  file(name: string, bytes: string): void {
    this.children.set(name, encoder.encode(bytes));
  }

  async getDirectoryHandle(name: string): Promise<FakeDirectory> {
    const child = this.children.get(name);
    if (child instanceof FakeDirectory) return child;
    throw new DOMException(name, child ? "TypeMismatchError" : "NotFoundError");
  }

  async getFileHandle(name: string): Promise<Uint8Array> {
    const child = this.children.get(name);
    if (child instanceof Uint8Array) return child;
    throw new DOMException(name, child ? "TypeMismatchError" : "NotFoundError");
  }

  async *entries(): AsyncIterable<readonly [string, ProbeEntry]> {
    for (const [name, child] of this.children) {
      yield [name, { kind: child instanceof FakeDirectory ? "directory" : "file" }];
    }
  }

  /** Stable listing of every path and file byte, to prove the probe changed nothing. */
  snapshot(prefix = ""): string[] {
    return Array.from(this.children.entries()).flatMap(([name, child]) =>
      child instanceof FakeDirectory
        ? [`${prefix}${name}/`].concat(child.snapshot(`${prefix}${name}/`))
        : [`${prefix}${name}=${bytesToHexLower(child)}`],
    );
  }
}

/** Seed the layout `packages/waffle/fs/opfs.ts` wrote before Phase 5. */
function seedLegacyOpfs(root: FakeDirectory, workspace: string): void {
  const legacy = root.directory(legacyOpfsDirectoryName(workspace));
  const metadata = legacy.directory("metadata");
  metadata.file("format-waffle-opfs-v1", "");
  metadata.file("snapshot-3-old.json", '{"version":1,"generation":3}');
  legacy.directory("data").file("p-ImsiOjEi", "payload-1");
}

interface FakeDatabase {
  version: number;
  readonly stores: readonly string[];
}

class FakeIndexedDb implements ProbeDatabaseFactory {
  readonly databasesByName = new Map<string, FakeDatabase>();
  /** Databases listed by `databases()` even if gone by the time they are opened. */
  readonly ghosts = new Set<string>();
  connections = 0;

  async databases(): Promise<readonly { readonly name?: string }[]> {
    const names = Array.from(this.databasesByName.keys()).concat(Array.from(this.ghosts));
    return names.map((name) => ({ name }));
  }

  open(name: string): ReturnType<ProbeDatabaseFactory["open"]> {
    const existing = this.databasesByName.get(name);
    let aborted = false;
    const db = existing ?? { version: 1, stores: [] };
    const request: ReturnType<ProbeDatabaseFactory["open"]> = {
      result: {
        objectStoreNames: { contains: (store) => db.stores.includes(store) },
        close: () => {
          this.connections--;
        },
      },
      transaction: {
        abort: () => {
          aborted = true;
        },
      },
      onsuccess: null,
      onerror: null,
      onupgradeneeded: null,
    };
    queueMicrotask(() => {
      if (!existing) request.onupgradeneeded?.(new Event("upgradeneeded") as IDBVersionChangeEvent);
      if (!existing && aborted) {
        request.onerror?.(new Event("error"));
        return;
      }
      if (!existing) this.databasesByName.set(name, db);
      this.connections++;
      request.onsuccess?.(new Event("success"));
    });
    return request;
  }
}

describe("K10 legacy fs/ storage is refused with UNSUPPORTED_FORMAT, never migrated", () => {
  test("a legacy OPFS workspace is refused and left byte-for-byte untouched", async () => {
    const root = new FakeDirectory();
    seedLegacyOpfs(root, "waffle-workspace");
    const before = root.snapshot();
    expectUnsupported(await rejection(rejectLegacyOpfsWorkspace("waffle-workspace", root)));
    expect(root.snapshot()).toEqual(before);
    expect(root.children.has("waffle-disks")).toBe(false);
    // The legacy directory name is per workspace, so other workspaces are not refused.
    await rejectLegacyOpfsWorkspace("another", root);
    // Names that are not plain ASCII use the same JSON + UTF-8 + base64url spelling.
    const unicode = new FakeDirectory();
    seedLegacyOpfs(unicode, "ws/é\u{1f600}");
    expect(legacyOpfsDirectoryName("ws/é\u{1f600}")).toMatch(/^bun-wasm-[A-Za-z0-9_-]+$/);
    expectUnsupported(await rejection(rejectLegacyOpfsWorkspace("ws/é\u{1f600}", unicode)));
  });

  test("an existing diskfs OPFS volume opens even beside leftover legacy state", async () => {
    const root = new FakeDirectory();
    seedLegacyOpfs(root, "waffle-workspace");
    root.directory("waffle-disks").directory("waffle-workspace").file("meta", "");
    await rejectLegacyOpfsWorkspace("waffle-workspace", root);
    // A diskfs directory without its meta lease file is not a volume yet.
    const partial = new FakeDirectory();
    seedLegacyOpfs(partial, "ws");
    partial.directory("waffle-disks").directory("ws");
    expectUnsupported(await rejection(rejectLegacyOpfsWorkspace("ws", partial)));
    // An empty origin and a legacy directory without metadata are not legacy workspaces.
    await rejectLegacyOpfsWorkspace("ws", new FakeDirectory());
    const stray = new FakeDirectory();
    stray.directory(legacyOpfsDirectoryName("ws")).directory("data");
    await rejectLegacyOpfsWorkspace("ws", stray);
  });

  test("an OPFS entry of the wrong kind is an I/O error, never an absent volume", async () => {
    const expectEio = (error: unknown, message: string) => {
      expect(error).toBeInstanceOf(VfsErrnoError);
      expect((error as VfsErrnoError).errno).toBe(Errno.EIO);
      expect((error as Error).message).toBe(message);
    };
    // A volume whose `meta` lease became a directory keeps its extents beside a legacy layout.
    const root = new FakeDirectory();
    seedLegacyOpfs(root, "ws");
    const volume = root.directory("waffle-disks").directory("ws");
    volume.directory("meta");
    volume.file("extent-0", "blocks");
    const before = root.snapshot();
    const meta = await rejection(rejectLegacyOpfsWorkspace("ws", root));
    expectEio(meta, 'OPFS entry "meta" is not a file');
    expect(root.snapshot()).toEqual(before);
    // The same holds for the directories on the way to it.
    const disks = new FakeDirectory();
    seedLegacyOpfs(disks, "ws");
    disks.file("waffle-disks", "");
    expectEio(
      await rejection(rejectLegacyOpfsWorkspace("ws", disks)),
      'OPFS entry "waffle-disks" is not a directory',
    );
  });

  /** A legacy layout beside a diskfs volume directory for "ws" that holds no `meta`. */
  function metaLessVolume(): { readonly root: FakeDirectory; readonly volume: FakeDirectory } {
    const root = new FakeDirectory();
    seedLegacyOpfs(root, "ws");
    return { root, volume: root.directory("waffle-disks").directory("ws") };
  }

  function expectMetaLessExtents(error: unknown): void {
    expect(error).toBeInstanceOf(VfsErrnoError);
    expect((error as VfsErrnoError).errno).toBe(Errno.EIO);
    expect((error as Error).message).toBe(
      'OPFS diskfs volume "ws" has extent files but no "meta" file',
    );
  }

  test("diskfs extents without their meta file are an I/O error, never an absent volume", async () => {
    // Beside a legacy layout the lost lease must not read as a legacy workspace.
    const { root, volume } = metaLessVolume();
    volume.file("e0", "blocks");
    const before = root.snapshot();
    expectMetaLessExtents(await rejection(rejectLegacyOpfsWorkspace("ws", root)));
    expect(root.snapshot()).toEqual(before);
    // Alone, it must not read as a new volume to format beside the extents.
    const alone = new FakeDirectory();
    alone.directory("waffle-disks").directory("ws").file("e12", "blocks");
    expectMetaLessExtents(await rejection(rejectLegacyOpfsWorkspace("ws", alone)));
    // The largest extent ID diskfs writes counts too.
    const largest = metaLessVolume();
    largest.volume.file("e4294967295", "blocks");
    expectMetaLessExtents(await rejection(rejectLegacyOpfsWorkspace("ws", largest.root)));
  });

  test("only files named as diskfs extents count as extents", async () => {
    const ignored: readonly (readonly [string, (volume: FakeDirectory) => void])[] = [
      ["an empty volume directory", () => {}],
      ["a non-extent file", (volume) => volume.file("metadata", "")],
      ["a temporary file", (volume) => volume.file("e0.tmp", "")],
      ["a directory named as an extent", (volume) => volume.directory("e0")],
      ["a zero-padded extent ID", (volume) => volume.file("e00", "")],
      ["an extent ID past 32 bits", (volume) => volume.file("e4294967296", "")],
    ];
    const misread: string[] = [];
    for (const [label, seed] of ignored) {
      const { root, volume } = metaLessVolume();
      seed(volume);
      const error = await rejection(rejectLegacyOpfsWorkspace("ws", root));
      if (!(error instanceof UnsupportedFormatError)) misread.push(`${label}: ${String(error)}`);
    }
    expect(misread).toEqual([]);
  });

  test("a meta file written while the extents are listed is a volume, never damage", async () => {
    // Where Web Locks are missing, another opener creates `meta`, then its first extent.
    const { root, volume } = metaLessVolume();
    volume.file("e0", "blocks");
    const listing = volume.entries.bind(volume);
    volume.entries = async function* () {
      volume.file("meta", "");
      yield* listing();
    };
    await rejectLegacyOpfsWorkspace("ws", root);
  });

  test("cancelling the probe while it lists the volume rejects at once", async () => {
    const { root, volume } = metaLessVolume();
    const { promise: pulled, resolve: pull } = Promise.withResolvers<"pulled">();
    volume.entries = () => ({
      [Symbol.asyncIterator]: () => ({
        next: () => {
          pull("pulled");
          return new Promise<never>(() => {});
        },
      }),
    });
    const controller = new AbortController();
    const reason = new Error("mount cancelled");
    const probe = rejection(rejectLegacyOpfsWorkspace("ws", root, controller.signal));
    // A probe that settles without reading the listing fails here instead of hanging.
    expect(await Promise.race([pulled, probe.then(() => "settled")])).toBe("pulled");
    controller.abort(reason);
    expect(await probe).toBe(reason);
  });

  test("a probe cancelled between listing reads starts no further read", async () => {
    const { root, volume } = metaLessVolume();
    const controller = new AbortController();
    const reason = new Error("mount cancelled");
    // The scan reads the entry's kind after its read resolves and before it asks for the next.
    const entry: ProbeEntry = {
      get kind(): ProbeEntry["kind"] {
        controller.abort(reason);
        return "file";
      },
    };
    let pulls = 0;
    // A second read ends the listing, so a scan that ignores the abort settles at once.
    volume.entries = () => ({
      [Symbol.asyncIterator]: () => ({
        next: async () => {
          pulls++;
          if (pulls > 1) return { value: undefined, done: true };
          return { value: ["notes", entry] as const, done: false };
        },
      }),
    });
    expect(await rejection(rejectLegacyOpfsWorkspace("ws", root, controller.signal))).toBe(reason);
    expect(pulls).toBe(1);
  });

  test("a probe cancelled after its meta lookup never starts the listing", async () => {
    const { root, volume } = metaLessVolume();
    const controller = new AbortController();
    const reason = new Error("mount cancelled");
    // The probe reads the lookup error's name once it has checked the signal, so this cancels
    // after the check and before the scan begins.
    class CancellingNotFound extends DOMException {
      override get name(): string {
        controller.abort(reason);
        return "NotFoundError";
      }
    }
    volume.getFileHandle = async () => {
      throw new CancellingNotFound("meta");
    };
    let listings = 0;
    volume.entries = () => {
      listings++;
      return (async function* () {})();
    };
    expect(await rejection(rejectLegacyOpfsWorkspace("ws", root, controller.signal))).toBe(reason);
    expect(listings).toBe(0);
  });

  test("a legacy IndexedDB workspace is refused without upgrading or creating databases", async () => {
    const idb = new FakeIndexedDb();
    idb.databasesByName.set("waffle-workspace", {
      version: 1,
      stores: ["metadata", "journal", "data"],
    });
    expectUnsupported(
      await rejection(
        rejectLegacyIndexedDbWorkspace("waffle-workspace", "waffle-diskfs-waffle-workspace", idb),
      ),
    );
    expect(idb.databasesByName.get("waffle-workspace")?.version).toBe(1);
    expect(Array.from(idb.databasesByName.keys())).toEqual(["waffle-workspace"]);
    expect(idb.connections).toBe(0);
  });

  test("diskfs, foreign and vanished IndexedDB databases are not mistaken for legacy ones", async () => {
    const idb = new FakeIndexedDb();
    idb.databasesByName.set("ws", { version: 1, stores: ["metadata", "journal", "data"] });
    idb.databasesByName.set("waffle-diskfs-ws", { version: 1, stores: ["disk"] });
    await rejectLegacyIndexedDbWorkspace("ws", "waffle-diskfs-ws", idb);

    idb.databasesByName.set("foreign", { version: 7, stores: ["metadata", "other"] });
    await rejectLegacyIndexedDbWorkspace("foreign", "waffle-diskfs-foreign", idb);
    expect(idb.databasesByName.get("foreign")?.version).toBe(7);

    idb.ghosts.add("vanished");
    await rejectLegacyIndexedDbWorkspace("vanished", "waffle-diskfs-vanished", idb);
    // The probe aborts the upgrade, so listing a database never recreates it.
    expect(idb.databasesByName.has("vanished")).toBe(false);
    expect(idb.connections).toBe(0);
  });
});

describe("diskfs OPFS layout naming and direct volume probing", () => {
  test("opfsExtentFileName and isDiskfsOpfsExtentName agree on valid u32 extent IDs", () => {
    for (const id of [0, 1, 42, MAX_EXTENT_ID]) {
      const name = opfsExtentFileName(id);
      expect(name).toBe(`e${id}`);
      expect(isDiskfsOpfsExtentName(name)).toBe(true);
    }
  });

  test("opfsExtentFileName rejects negative, non-integer, and out-of-range extent IDs", () => {
    for (const bad of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, MAX_EXTENT_ID + 1]) {
      expect(() => opfsExtentFileName(bad)).toThrow(RangeError);
    }
  });

  test("isDiskfsOpfsExtentName rejects malformed and out-of-range extent names", () => {
    for (const bad of ["e", "e00", "e01", "e-1", "e4294967296", "e0.tmp", DISKFS_OPFS_META]) {
      expect(isDiskfsOpfsExtentName(bad)).toBe(false);
    }
  });

  test("hasDiskfsOpfsVolume distinguishes absent, empty, present, damaged, wrong-kind, and aborted probes", async () => {
    const emptyRoot = new FakeDirectory();
    expect(await hasDiskfsOpfsVolume(emptyRoot, "ws")).toBe(false);

    const noVolume = new FakeDirectory();
    noVolume.directory(DISKFS_OPFS_ROOT);
    expect(await hasDiskfsOpfsVolume(noVolume, "ws")).toBe(false);

    const emptyVolume = new FakeDirectory();
    emptyVolume.directory(DISKFS_OPFS_ROOT).directory("ws");
    expect(await hasDiskfsOpfsVolume(emptyVolume, "ws")).toBe(false);

    const present = new FakeDirectory();
    present.directory(DISKFS_OPFS_ROOT).directory("ws").file(DISKFS_OPFS_META, "");
    expect(await hasDiskfsOpfsVolume(present, "ws")).toBe(true);

    const damaged = new FakeDirectory();
    damaged.directory(DISKFS_OPFS_ROOT).directory("ws").file(opfsExtentFileName(0), "blocks");
    const damagedErr = await rejection(hasDiskfsOpfsVolume(damaged, "ws"));
    expect(damagedErr).toBeInstanceOf(VfsErrnoError);
    expect((damagedErr as VfsErrnoError).errno).toBe(Errno.EIO);
    expect((damagedErr as Error).message).toBe(
      `OPFS diskfs volume "ws" has extent files but no "${DISKFS_OPFS_META}" file`,
    );

    const wrongRoot = new FakeDirectory();
    wrongRoot.file(DISKFS_OPFS_ROOT, "");
    const wrongRootErr = await rejection(hasDiskfsOpfsVolume(wrongRoot, "ws"));
    expect(wrongRootErr).toBeInstanceOf(VfsErrnoError);
    expect((wrongRootErr as VfsErrnoError).errno).toBe(Errno.EIO);
    expect((wrongRootErr as Error).message).toBe(
      `OPFS entry "${DISKFS_OPFS_ROOT}" is not a directory`,
    );

    const wrongMeta = new FakeDirectory();
    wrongMeta.directory(DISKFS_OPFS_ROOT).directory("ws").directory(DISKFS_OPFS_META);
    const wrongMetaErr = await rejection(hasDiskfsOpfsVolume(wrongMeta, "ws"));
    expect(wrongMetaErr).toBeInstanceOf(VfsErrnoError);
    expect((wrongMetaErr as VfsErrnoError).errno).toBe(Errno.EIO);
    expect((wrongMetaErr as Error).message).toBe(`OPFS entry "${DISKFS_OPFS_META}" is not a file`);

    const controller = new AbortController();
    const reason = new Error("probe aborted");
    controller.abort(reason);
    expect(await rejection(hasDiskfsOpfsVolume(present, "ws", controller.signal))).toBe(reason);
  });
});

/* ---- WAFDA001 is the only archive format; its byte encodings are canonical. ---- */

const META: ArchiveMetadata = {
  mode: 0o644,
  uid: 0,
  gid: 0,
  atimeNs: 0n,
  mtimeNs: 0n,
  ctimeNs: 0n,
  inodeSeal: false,
  treeSeal: false,
};
const MANIFEST = encodeManifestFrame({
  format: ARCHIVE_FORMAT_V1,
  sourceUuid: "k10",
  features: 0,
  commit: 1n,
});
const ROOT = encodeDirectoryFrame({
  inodeId: 1n,
  parentId: 0n,
  name: new Uint8Array(),
  metadata: { ...META, mode: 0o755 },
});

function concat(parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.byteLength, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

interface Counts {
  readonly entries: bigint;
  readonly inodes: bigint;
}

function archiveOf(
  frames: readonly Uint8Array[],
  counts: Counts,
  magic = ARCHIVE_MAGIC,
): Uint8Array {
  const hasher = new Sha256Hasher();
  hasher.update(magic);
  for (const frame of frames) hasher.update(frame);
  const end = encodeEndFrame({
    ...counts,
    logicalBytes: 0n,
    storedBytes: 0n,
    sha256: bytesToHexLower(hasher.digest()),
  });
  const parts: Uint8Array[] = [magic];
  return concat(parts.concat(frames, [end]));
}

/** A FILE frame whose base64url name is spelled verbatim, bypassing the canonical encoder. */
function namedFile(name: string): Uint8Array[] {
  const metadata =
    '{"mode":420,"uid":0,"gid":0,"atimeNs":"0","mtimeNs":"0","ctimeNs":"0","inodeSeal":false,"treeSeal":false}';
  return [
    encodeFrame(
      ArchiveFrameKind.FILE,
      encoder.encode(
        `{"inodeId":"2","parentId":"1","name":${JSON.stringify(name)},"metadata":${metadata},"size":"0"}`,
      ),
    ),
    encodeFileEndFrame({ inodeId: 2n, finalOffset: 0n }),
  ];
}

function header(kind: number, flags: number, payloadLength: number): Uint8Array {
  const out = new Uint8Array(8);
  const view = new DataView(out.buffer);
  out[0] = kind;
  out[1] = flags;
  view.setUint32(4, payloadLength, true);
  return out;
}

function streamOf(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new Blob([Uint8Array.from(bytes)]).stream();
}

async function importRefused(bytes: Uint8Array, code: ArchiveErrorCode): Promise<void> {
  const env = memoryWorkspaces();
  const error = await rejection(env.workspaces.import(streamOf(bytes), { name: "refused" }));
  expect(error).toBeInstanceOf(ArchiveError);
  expect((error as ArchiveError).code).toBe(code);
  expect(await env.workspaces.list()).toEqual([]);
  expect(env.drafts.size).toBe(0);
  expect(env.leased.size).toBe(0);
}

async function importedNames(bytes: Uint8Array): Promise<string[]> {
  const env = memoryWorkspaces();
  const info = await env.workspaces.import(streamOf(bytes), { name: "accepted" });
  const session = await env.workspaces.open(info.id, { writable: false });
  try {
    const names: string[] = [];
    for await (const page of session.filesystem.readdir(".")) {
      for (const entry of page) names.push(bytesToHexLower(entry.name));
    }
    return names;
  } finally {
    await session.close();
  }
}

describe("K10 WAFDA001 archive byte encodings and framing", () => {
  test("canonical base64url names round-trip raw bytes; padding, whitespace and trailing bits are refused", async () => {
    const raw = new Uint8Array([0x80, 0x81, 0xef, 0xbf, 0xbd, 0x5c]);
    expect(encodeBase64Url(raw)).toBe("gIHvv71c");
    expect(
      await importedNames(
        archiveOf([MANIFEST, ROOT].concat(namedFile("gIHvv71c")), { entries: 2n, inodes: 2n }),
      ),
    ).toEqual([bytesToHexLower(raw)]);
    // One byte "a" and two bytes "aa" with zero trailing bits.
    expect(
      await importedNames(
        archiveOf([MANIFEST, ROOT].concat(namedFile("YQ")), { entries: 2n, inodes: 2n }),
      ),
    ).toEqual(["61"]);
    expect(
      await importedNames(
        archiveOf([MANIFEST, ROOT].concat(namedFile("YWE")), { entries: 2n, inodes: 2n }),
      ),
    ).toEqual(["6161"]);
    for (const spelling of ["YR", "YWF", "YQ==", "YQ=", " YQ", "YQ\n", "Y+Q", "Y/Q", "YQ\u00e9"]) {
      await importRefused(
        archiveOf([MANIFEST, ROOT].concat(namedFile(spelling)), { entries: 2n, inodes: 2n }),
        "INVALID_CONTROL",
      );
    }
  });

  test("pre-Phase-5 workspace archives are refused by magic, not migrated", async () => {
    for (const magic of ["WAFLAR02", "WAFLAR03"]) {
      await importRefused(
        archiveOf([MANIFEST, ROOT], { entries: 1n, inodes: 1n }, encoder.encode(magic)),
        "INVALID_MAGIC",
      );
    }
  });

  test("frame headers are validated before their payload is read", async () => {
    // Each header claims a payload that is never sent: INVALID_FRAME, not TRUNCATED, proves the
    // header was refused before the parser tried to allocate or read it.
    for (const bad of [
      header(ArchiveFrameKind.DIRECTORY, 0, 65_537),
      header(ArchiveFrameKind.DIRECTORY, 1, 16),
      header(0, 0, 16),
      header(ArchiveFrameKind.END + 1, 0, 16),
    ]) {
      await importRefused(concat([ARCHIVE_MAGIC, MANIFEST, ROOT, bad]), "INVALID_FRAME");
    }
    const reserved = header(ArchiveFrameKind.DIRECTORY, 0, 16);
    reserved[2] = 1;
    await importRefused(concat([ARCHIVE_MAGIC, MANIFEST, ROOT, reserved]), "INVALID_FRAME");
  });

  test("truncation, forged END counts and trailing bytes never publish a workspace", async () => {
    const file = [
      encodeFileFrame({
        inodeId: 2n,
        parentId: 1n,
        name: encoder.encode("f"),
        metadata: META,
        size: 0n,
      }),
      encodeFileEndFrame({ inodeId: 2n, finalOffset: 0n }),
    ];
    const valid = archiveOf([MANIFEST, ROOT].concat(file), { entries: 2n, inodes: 2n });
    expect(await importedNames(valid)).toEqual(["66"]);
    await importRefused(valid.subarray(0, valid.byteLength - 1), "TRUNCATED");
    await importRefused(concat([ARCHIVE_MAGIC, MANIFEST, ROOT].concat(file)), "TRUNCATED");
    // The digest matches the frames, so only the END counts can catch these.
    await importRefused(
      archiveOf([MANIFEST, ROOT].concat(file), { entries: 3n, inodes: 2n }),
      "INVALID_CONTROL",
    );
    await importRefused(
      archiveOf([MANIFEST, ROOT].concat(file), { entries: 2n, inodes: 1n }),
      "INVALID_CONTROL",
    );
    await importRefused(concat([valid, new Uint8Array([0])]), "TRAILING_DATA");
  });
});
