import { expect, test } from "bun:test";
import {
  ARCHIVE_FORMAT_V1,
  ARCHIVE_FRAME_HEADER_BYTES,
  ARCHIVE_MAGIC,
  ARCHIVE_MAX_DATA_CHUNK_BYTES,
  ArchiveError,
  ArchiveFrameKind,
  bytesToHexLower,
  decodeDataFrame,
  decodeDirectoryFrame,
  decodeEndFrame,
  decodeFifoFrame,
  decodeFileFrame,
  decodeFrameHeader,
  decodeHardlinkFrame,
  decodeHoleFrame,
  decodeSymlinkFrame,
  encodeDirectoryFrame,
  encodeEndFrame,
  encodeFileEndFrame,
  encodeFileFrame,
  encodeFrame,
  encodeManifestFrame,
  encodeSymlinkFrame,
  type ArchiveErrorCode,
  type ArchiveMetadata,
  type EndFrame,
} from "../vfs/archive/format.js";
import { exportWorkspaceArchive } from "../vfs/archive/index.js";
import { Sha256Hasher } from "../vfs/diskfs/crc32.js";
import { FaultingMemoryDisk } from "../vfs/diskfs/disk.js";
import { DiskfsDriver } from "../vfs/diskfs/engine.js";
import { DISKFS_SYMLINK_TARGET_MAX } from "../vfs/diskfs/codec.js";
import { Errno, VfsErrnoError } from "../vfs/errno.js";
import type { RootedFilesystem } from "../vfs/public/types.js";
import { ROOT_CALLER, type BytePath } from "../vfs/types.js";
import { memoryWorkspaces, type MemoryWorkspaces } from "./fixtures/workspace-memory.js";

/** Spec §16.1: a frame payload never exceeds 65,536 bytes. */
const ARCHIVE_MAX_PAYLOAD_BYTES = 65_536;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

type EntryKind = "directory" | "file" | "symlink" | "fifo" | "hardlink";

interface ArchivedEntry {
  readonly path: string;
  readonly name: Uint8Array;
  readonly kind: EntryKind;
  readonly inodeId: bigint;
  readonly metadata?: ArchiveMetadata;
  readonly size?: bigint;
  readonly target?: Uint8Array;
}

interface ParsedArchive {
  readonly entries: ArchivedEntry[];
  readonly data: Map<bigint, Uint8Array[]>;
  readonly holes: Map<bigint, bigint>;
  readonly kinds: number[];
  readonly end: EndFrame | undefined;
}

function joinPath(parent: string, name: Uint8Array): string {
  const text = decoder.decode(name);
  return parent === "/" ? `/${text}` : `${parent}/${text}`;
}

class ArchiveReader {
  readonly parsed: ParsedArchive = {
    entries: [],
    data: new Map(),
    holes: new Map(),
    kinds: [],
    end: undefined,
  };
  private readonly directories = new Map<bigint, string>();
  private end: EndFrame | undefined;

  frame(chunk: Uint8Array): void {
    expect(chunk.byteLength).toBeLessThanOrEqual(
      ARCHIVE_FRAME_HEADER_BYTES + ARCHIVE_MAX_PAYLOAD_BYTES,
    );
    const header = decodeFrameHeader(chunk.subarray(0, ARCHIVE_FRAME_HEADER_BYTES));
    const payload = chunk.subarray(ARCHIVE_FRAME_HEADER_BYTES);
    // Every exported chunk is exactly one complete frame.
    expect(payload.byteLength).toBe(header.payloadLength);
    this.parsed.kinds.push(header.kind);
    this.decode(header.kind, payload);
  }

  result(): ParsedArchive {
    return { ...this.parsed, end: this.end };
  }

  private entry(entry: Omit<ArchivedEntry, "path">, parentId: bigint): void {
    const parent = this.directories.get(parentId);
    const path = parent === undefined ? "/" : joinPath(parent, entry.name);
    if (entry.kind === "directory") this.directories.set(entry.inodeId, path);
    this.parsed.entries.push({ ...entry, path });
  }

  private decode(kind: number, payload: Uint8Array): void {
    if (kind === ArchiveFrameKind.DIRECTORY) {
      const frame = decodeDirectoryFrame(payload);
      this.entry({ ...frame, kind: "directory" }, frame.parentId);
    } else if (kind === ArchiveFrameKind.FILE) {
      const frame = decodeFileFrame(payload);
      this.entry({ ...frame, kind: "file" }, frame.parentId);
    } else if (kind === ArchiveFrameKind.SYMLINK) {
      const frame = decodeSymlinkFrame(payload);
      this.entry({ ...frame, kind: "symlink" }, frame.parentId);
    } else if (kind === ArchiveFrameKind.FIFO) {
      const frame = decodeFifoFrame(payload);
      this.entry({ ...frame, kind: "fifo" }, frame.parentId);
    } else if (kind === ArchiveFrameKind.HARDLINK) {
      const frame = decodeHardlinkFrame(payload);
      this.entry(
        { name: frame.name, kind: "hardlink", inodeId: frame.targetInodeId },
        frame.parentId,
      );
    } else {
      this.payload(kind, payload);
    }
  }

  private payload(kind: number, payload: Uint8Array): void {
    if (kind === ArchiveFrameKind.DATA) {
      const frame = decodeDataFrame(payload);
      expect(frame.data.byteLength).toBeLessThanOrEqual(ARCHIVE_MAX_DATA_CHUNK_BYTES);
      const parts = this.parsed.data.get(frame.inodeId) ?? [];
      this.parsed.data.set(frame.inodeId, parts.concat([frame.data.slice()]));
    } else if (kind === ArchiveFrameKind.HOLE) {
      const frame = decodeHoleFrame(payload);
      this.parsed.holes.set(
        frame.inodeId,
        (this.parsed.holes.get(frame.inodeId) ?? 0n) + frame.length,
      );
    } else if (kind === ArchiveFrameKind.END) {
      this.end = decodeEndFrame(payload);
    }
  }
}

/** Read an archive stream to the end or to its first failure, keeping every delivered frame. */
async function drain(stream: ReadableStream<Uint8Array>): Promise<{
  readonly archive: ParsedArchive;
  readonly error: unknown;
  readonly bytes: Uint8Array;
}> {
  const reader = stream.getReader();
  const archive = new ArchiveReader();
  const chunks: Uint8Array[] = [];
  let error: unknown;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      if (chunks.length === 0) expect(next.value).toEqual(ARCHIVE_MAGIC);
      else archive.frame(next.value);
      chunks.push(next.value);
    }
  } catch (caught) {
    error = caught;
  }
  return { archive: archive.result(), error, bytes: concat(chunks) };
}

async function exported(
  stream: ReadableStream<Uint8Array>,
): Promise<ParsedArchive & { bytes: Uint8Array }> {
  const result = await drain(stream);
  if (result.error !== undefined) throw result.error;
  expect(result.archive.end).toBeDefined();
  return { ...result.archive, bytes: result.bytes };
}

function concat(chunks: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0));
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function streamOf(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new Blob([Uint8Array.from(bytes)]).stream();
}

function payloadOf(archive: ParsedArchive, path: string): Uint8Array {
  const entry = archive.entries.find((item) => item.path === path);
  if (!entry) throw new Error(`missing ${path}`);
  return concat(archive.data.get(entry.inodeId) ?? []);
}

function expectArchiveError(error: unknown, code: ArchiveErrorCode): void {
  expect(error).toBeInstanceOf(ArchiveError);
  expect((error as ArchiveError).code).toBe(code);
}

async function rejection(work: Promise<unknown>): Promise<unknown> {
  return work.then(
    () => {
      throw new Error("Expected rejection");
    },
    (error: unknown) => error,
  );
}

function expectReleased(env: MemoryWorkspaces): void {
  expect(env.leased.size).toBe(0);
  expect(env.probe.released).toBe(env.probe.captured);
}

async function writeFile(fs: RootedFilesystem, path: BytePath, bytes: Uint8Array): Promise<void> {
  const file = await fs.open(path, { access: "write", create: true, truncate: true });
  try {
    if (bytes.byteLength > 0) await file.write(bytes);
  } finally {
    await file.close();
  }
}

async function populated(
  env: MemoryWorkspaces,
  build: (fs: RootedFilesystem) => Promise<void>,
): Promise<string> {
  const info = await env.workspaces.create({ name: "source" });
  const session = await env.workspaces.open(info.id);
  try {
    await build(session.filesystem);
  } finally {
    await session.close();
  }
  return info.id;
}

async function readdirNames(fs: RootedFilesystem, path: BytePath): Promise<Uint8Array[]> {
  const names: Uint8Array[] = [];
  for await (const page of fs.readdir(path, { pageEntries: 64 })) {
    for (const entry of page) names.push(entry.name);
  }
  return names;
}

for (const size of [0, 1, 61_439, 61_440, 61_441, 65_536, 3 * 65_536 + 7]) {
  test(`export carries exact metadata and bounded file bytes for ${size}`, async () => {
    const env = memoryWorkspaces();
    const mtimeNs = 1_650_000_000_123_456_789n;
    const id = await populated(env, async (fs) => {
      await writeFile(fs, "file", new Uint8Array(size).fill(65));
      await fs.chmod("file", 0o640);
      await fs.setTimes("file", { mtimeNs });
    });
    const archive = await exported(env.workspaces.export(id));
    expect(archive.entries.map((entry) => entry.path)).toEqual(["/", "/file"]);
    const file = archive.entries[1]!;
    expect(file).toMatchObject({ kind: "file", size: BigInt(size) });
    expect(file.metadata).toMatchObject({
      mode: 0o640,
      mtimeNs,
      inodeSeal: false,
      treeSeal: false,
    });
    const bytes = payloadOf(archive, "/file");
    expect(bytes.byteLength).toBe(size);
    expect(bytes.every((byte) => byte === 65)).toBe(true);
    expect(archive.end).toMatchObject({
      entries: 2n,
      inodes: 2n,
      logicalBytes: BigInt(size),
      storedBytes: BigInt(size),
    });
    expect(env.probe.captured).toBe(1);
    expectReleased(env);
  });
}

test("empty workspace exports a root-only archive with exact END counts", async () => {
  const env = memoryWorkspaces();
  const info = await env.workspaces.create({ name: "empty" });
  const archive = await exported(env.workspaces.export(info.id));
  expect(archive.entries.map((entry) => [entry.path, entry.kind])).toEqual([["/", "directory"]]);
  expect(archive.kinds).toEqual([
    ArchiveFrameKind.MANIFEST,
    ArchiveFrameKind.DIRECTORY,
    ArchiveFrameKind.END,
  ]);
  expect(archive.end).toMatchObject({ entries: 1n, inodes: 1n, logicalBytes: 0n, storedBytes: 0n });
  expectReleased(env);
});

test("export walks every directory page depth-first, parents first, each path exactly once", async () => {
  const env = memoryWorkspaces();
  const wide = Array.from({ length: 300 }, (_, index) => `wide/${String(index).padStart(3, "0")}`);
  const files = ["z", "a-/file", "a/z", "a/a", "a.a", "😀/z", "é/x"].concat(wide);
  const id = await populated(env, async (fs) => {
    for (const dir of ["a-", "a", "😀", "é", "wide"]) await fs.mkdir(dir);
    for (const path of files.toReversed()) await writeFile(fs, path, new Uint8Array());
  });
  const first = await exported(env.workspaces.export(id));
  const paths = first.entries.map((entry) => entry.path);
  expect(paths.toSorted()).toEqual(
    ["/", "/a", "/a-", "/wide", "/é", "/😀"].concat(files.map((path) => `/${path}`)).toSorted(),
  );
  expect(new Set(paths).size).toBe(paths.length);
  // Depth-first: once a directory's subtree is left, no later entry returns to it.
  const closed = new Set<string>();
  let stack = ["/"];
  for (const path of paths.slice(1)) {
    const parent = path.slice(0, path.lastIndexOf("/")) || "/";
    expect(closed.has(parent)).toBe(false);
    while (stack.length > 0 && stack.at(-1) !== parent) closed.add(stack.pop()!);
    expect(stack.at(-1)).toBe(parent);
    stack = stack.concat([path]);
  }
  // Within a directory the archive follows the directory's own listing order.
  const session = await env.workspaces.open(id, { writable: false });
  try {
    const listed = (await readdirNames(session.filesystem, "wide")).map(
      (name) => `/wide/${decoder.decode(name)}`,
    );
    expect(paths.filter((path) => path.startsWith("/wide/"))).toEqual(listed);
  } finally {
    await session.close();
  }
  // An unchanged workspace exports the same bytes again.
  const second = await exported(env.workspaces.export(id));
  expect(bytesToHexLower(second.bytes)).toBe(bytesToHexLower(first.bytes));
  expectReleased(env);
});

test("export refuses a workspace with a live writer instead of mixing its cut", async () => {
  const env = memoryWorkspaces();
  const id = await populated(env, async (fs) => writeFile(fs, "file", encoder.encode("old")));
  const session = await env.workspaces.open(id);
  try {
    const result = await drain(env.workspaces.export(id));
    expect(result.error).toBeInstanceOf(VfsErrnoError);
    expect((result.error as VfsErrnoError).errno).toBe(Errno.EBUSY);
    expect(result.archive.kinds).toEqual([]);
    // The refused export leaves the caller's session usable.
    await writeFile(session.filesystem, "file", encoder.encode("new"));
  } finally {
    await session.close();
  }
  const archive = await exported(env.workspaces.export(id));
  expect(decoder.decode(payloadOf(archive, "/file"))).toBe("new");
  expectReleased(env);
});

test("export holds the volume for its whole stream, so later writes land after its cut", async () => {
  const env = memoryWorkspaces();
  const size = 3 * 65_536 + 1;
  const id = await populated(env, async (fs) =>
    writeFile(fs, "file", new Uint8Array(size).fill(65)),
  );
  const reader = env.workspaces.export(id).getReader();
  const archive = new ArchiveReader();
  const chunks: Uint8Array[] = [];
  for (;;) {
    const next = await reader.read();
    if (next.done) break;
    chunks.push(next.value);
    if (chunks.length > 1) archive.frame(next.value);
    if (archive.parsed.kinds.at(-1) !== ArchiveFrameKind.DATA || chunks.length !== 5) continue;
    // Mid-payload: no writer can open the volume, so no write can tear the archive.
    expect(env.leased.size).toBe(1);
    const busy = await rejection(env.workspaces.open(id));
    expect((busy as VfsErrnoError).errno).toBe(Errno.EBUSY);
  }
  const parsed = archive.result();
  expect(payloadOf(parsed, "/file").every((byte) => byte === 65)).toBe(true);
  expectReleased(env);

  // A write after completion belongs to a later cut; the completed archive still restores the old one.
  const session = await env.workspaces.open(id);
  try {
    await writeFile(session.filesystem, "file", new Uint8Array([90]));
  } finally {
    await session.close();
  }
  const copy = await env.workspaces.import(streamOf(concat(chunks)), { name: "copy" });
  const restored = await env.workspaces.open(copy.id, { writable: false });
  try {
    const bytes = (await restored.filesystem.readFile("file")).bytes;
    expect(bytes.byteLength).toBe(size);
    expect(bytes.every((byte) => byte === 65)).toBe(true);
  } finally {
    await restored.close();
  }
  const later = await exported(env.workspaces.export(id));
  expect(payloadOf(later, "/file")).toEqual(new Uint8Array([90]));
  expectReleased(env);
});

test("pre-aborted export rejects without ever taking the workspace lease", async () => {
  const env = memoryWorkspaces();
  const id = await populated(env, async (fs) => writeFile(fs, "file", encoder.encode("data")));
  const holder = await env.workspaces.open(id);
  try {
    const controller = new AbortController();
    controller.abort();
    const acquires = env.probe.acquires;
    const result = await drain(env.workspaces.export(id, { signal: controller.signal }));
    // ABORTED, not EBUSY: the export did not even contend for the held lease.
    expectArchiveError(result.error, "ABORTED");
    expect(env.probe.acquires).toBe(acquires);
    expect(result.archive.kinds).toEqual([]);
  } finally {
    await holder.close();
  }
  expectReleased(env);
});

test("abort mid-payload releases the pinned revision and lease without another pull", async () => {
  const env = memoryWorkspaces();
  const id = await populated(env, async (fs) =>
    writeFile(fs, "file", new Uint8Array(1 << 20).fill(7)),
  );
  const controller = new AbortController();
  const reader = env.workspaces.export(id, { signal: controller.signal }).getReader();
  const archive = new ArchiveReader();
  expect((await reader.read()).value).toEqual(ARCHIVE_MAGIC);
  while (!archive.parsed.kinds.includes(ArchiveFrameKind.DATA)) {
    const next = await reader.read();
    if (next.done) throw new Error("archive ended before payload");
    archive.frame(next.value);
  }
  expect(env.leased.size).toBe(1);
  expect(env.probe.captured - env.probe.released).toBe(1);
  controller.abort();
  // The consumer is idle; abort alone must hand the workspace back.
  for (let turn = 0; turn < 10 && env.leased.size > 0; turn++) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  expectReleased(env);
  expectArchiveError(await rejection(reader.read()), "ABORTED");
  const reopened = await env.workspaces.open(id);
  await reopened.close();
});

test("abort during an in-flight pull rejects ABORTED and releases everything", async () => {
  const env = memoryWorkspaces();
  const id = await populated(env, async (fs) =>
    writeFile(fs, "file", new Uint8Array(1 << 20).fill(7)),
  );
  const controller = new AbortController();
  env.probe.onReadPages = () => {
    if (env.probe.readPages === 3) controller.abort();
  };
  const { error, archive } = await drain(env.workspaces.export(id, { signal: controller.signal }));
  expect(env.probe.readPages).toBe(3);
  expectArchiveError(error, "ABORTED");
  expect(archive.kinds).not.toContain(ArchiveFrameKind.END);
  expectReleased(env);
});

test("cancelling mid-file stops reading pages and releases the revision and lease", async () => {
  const env = memoryWorkspaces();
  const id = await populated(env, async (fs) =>
    writeFile(fs, "file", new Uint8Array(4 << 20).fill(3)),
  );
  const reader = env.workspaces.export(id).getReader();
  let dataFrames = 0;
  while (dataFrames === 0) {
    const next = await reader.read();
    if (next.done) throw new Error("archive ended before payload");
    if (next.value[0] === ArchiveFrameKind.DATA) dataFrames++;
  }
  await reader.cancel();
  expect(env.probe.readPages).toBeLessThanOrEqual(3);
  expectReleased(env);
  const reopened = await env.workspaces.open(id);
  await reopened.close();
});

test("a large file streams one bounded frame per pull without reading ahead", async () => {
  const env = memoryWorkspaces();
  const size = 8 * 1024 * 1024 + 1;
  const id = await populated(env, async (fs) =>
    writeFile(fs, "file", new Uint8Array(size).fill(1)),
  );
  const reader = env.workspaces.export(id).getReader();
  let dataFrames = 0;
  let bytes = 0;
  for (;;) {
    const next = await reader.read();
    if (next.done) break;
    expect(next.value.byteLength).toBeLessThanOrEqual(
      ARCHIVE_FRAME_HEADER_BYTES + ARCHIVE_MAX_PAYLOAD_BYTES,
    );
    if (next.value[0] !== ArchiveFrameKind.DATA) continue;
    dataFrames++;
    bytes += next.value.byteLength - ARCHIVE_FRAME_HEADER_BYTES - 16;
    const pages = env.probe.readPages;
    await new Promise<void>((resolve) => setImmediate(resolve));
    // An idle consumer stops the exporter. Read-ahead is bounded by the two single-frame queues
    // (archive stream and workspace stream), never by the file size.
    expect(env.probe.readPages).toBeLessThanOrEqual(pages + 2);
    expect(env.probe.readPages).toBeLessThanOrEqual(dataFrames + 2);
    expect(env.leased.size).toBe(1);
  }
  expect(bytes).toBe(size);
  expect(env.probe.readPages).toBe(Math.ceil(size / 4096 / 15));
  expectReleased(env);
});

test("archive byte and entry limits refuse export before END and release the lease", async () => {
  const env = memoryWorkspaces();
  const id = await populated(env, async (fs) => {
    await writeFile(fs, "dense", new Uint8Array(10).fill(9));
    const sparse = await fs.open("sparse", { access: "write", create: true });
    await sparse.truncate(1n << 20n);
    await sparse.close();
    await fs.symlink("dense", "link");
  });
  for (const limits of [{ maxLogicalBytes: 9n }, { maxStoredBytes: 9n }, { maxEntries: 3 }]) {
    const result = await drain(env.workspaces.export(id, { limits }));
    expectArchiveError(result.error, "LIMIT_EXCEEDED");
    expect(result.archive.kinds).not.toContain(ArchiveFrameKind.END);
    expectReleased(env);
  }
  // Holes are logical bytes, not stored bytes.
  const sparseOnly = await exported(env.workspaces.export(id, { limits: { maxStoredBytes: 10n } }));
  expect(sparseOnly.end).toMatchObject({
    entries: 4n,
    logicalBytes: 10n + (1n << 20n),
    storedBytes: 10n,
  });
  expect(
    sparseOnly.holes.get(sparseOnly.entries.find((entry) => entry.path === "/sparse")!.inodeId),
  ).toBe(1n << 20n);
  const logical = await drain(
    env.workspaces.export(id, { limits: { maxLogicalBytes: 1n << 20n } }),
  );
  expectArchiveError(logical.error, "LIMIT_EXCEEDED");
  expectReleased(env);
});

test("mode 000 files and directories export their bytes and restore their modes", async () => {
  const env = memoryWorkspaces();
  const id = await populated(env, async (fs) => {
    await writeFile(fs, "secret", encoder.encode("hidden"));
    await fs.mkdir("locked");
    await writeFile(fs, "locked/inner", encoder.encode("inside"));
    await fs.chmod("secret", 0);
    await fs.chmod("locked", 0);
  });
  const archive = await exported(env.workspaces.export(id));
  expect(decoder.decode(payloadOf(archive, "/secret"))).toBe("hidden");
  expect(decoder.decode(payloadOf(archive, "/locked/inner"))).toBe("inside");
  expect(archive.entries.find((entry) => entry.path === "/locked")?.metadata?.mode).toBe(0);
  const copy = await env.workspaces.import(streamOf(archive.bytes), { name: "copy" });
  const restored = await env.workspaces.open(copy.id, { writable: false });
  try {
    expect((await restored.filesystem.stat("secret")).mode & 0o7777).toBe(0);
    expect((await restored.filesystem.stat("locked")).mode & 0o7777).toBe(0);
    expect(decoder.decode((await restored.filesystem.readFile("locked/inner")).bytes)).toBe(
      "inside",
    );
  } finally {
    await restored.close();
  }
  expectReleased(env);
});

test("raw byte names, literal backslashes and NAME_MAX names round-trip exactly", async () => {
  const env = memoryWorkspaces();
  const names = [
    encoder.encode("a\\b"),
    new Uint8Array([0x61, 0x80, 0x62]),
    new Uint8Array([0x61, 0xff, 0x62]),
    new Uint8Array([0xed, 0xa0, 0x80]),
    new Uint8Array(255).fill(0xfe),
  ];
  const id = await populated(env, async (fs) => {
    for (const [index, name] of names.entries())
      await writeFile(fs, name, new Uint8Array([index + 1]));
  });
  const archive = await exported(env.workspaces.export(id));
  const archived = archive.entries.slice(1).map((entry) => bytesToHexLower(entry.name));
  expect(archived.toSorted()).toEqual(names.map((name) => bytesToHexLower(name)).toSorted());
  const copy = await env.workspaces.import(streamOf(archive.bytes), { name: "copy" });
  const restored = await env.workspaces.open(copy.id, { writable: false });
  try {
    const listed = await readdirNames(restored.filesystem, ".");
    expect(listed.map((name) => bytesToHexLower(name)).toSorted()).toEqual(archived.toSorted());
    for (const [index, name] of names.entries()) {
      expect((await restored.filesystem.readFile(name)).bytes).toEqual(new Uint8Array([index + 1]));
    }
  } finally {
    await restored.close();
  }
  expectReleased(env);
});

test("symlinks keep raw targets and their own metadata without being followed", async () => {
  const env = memoryWorkspaces();
  const targets = new Map<string, Uint8Array>([
    ["a-relative", encoder.encode("./missing//../item")],
    ["b-dangling", encoder.encode("/dangling")],
    ["cycle-a", encoder.encode("cycle-b")],
    ["cycle-b", encoder.encode("cycle-a")],
    ["unicode", encoder.encode("../é/😀/\u{10000}/\u{10ffff}/\\x")],
    ["raw", new Uint8Array([0x2e, 0x2f, 0x80, 0xff])],
    ["long", new Uint8Array(DISKFS_SYMLINK_TARGET_MAX).fill(0x78)],
  ]);
  const linkMtime = 12_345_000_000n;
  const id = await populated(env, async (fs) => {
    for (const [name, target] of targets) await fs.symlink(target, name);
    await fs.setTimes("a-relative", { mtimeNs: linkMtime }, { follow: false });
  });
  const archive = await exported(env.workspaces.export(id));
  const links = archive.entries.filter((entry) => entry.kind === "symlink");
  expect(links.map((entry) => entry.path).toSorted()).toEqual(
    Array.from(targets.keys(), (name) => `/${name}`).toSorted(),
  );
  for (const link of links) expect(link.target).toEqual(targets.get(link.path.slice(1))!);
  expect(links.find((entry) => entry.path === "/a-relative")?.metadata?.mtimeNs).toBe(linkMtime);
  expect(archive.kinds).not.toContain(ArchiveFrameKind.DATA);
  expect(archive.end).toMatchObject({ entries: 8n, inodes: 8n, logicalBytes: 0n, storedBytes: 0n });
  // Links are metadata: exporting them pins no file revision.
  expect(env.probe.captured).toBe(0);
  const copy = await env.workspaces.import(streamOf(archive.bytes), { name: "copy" });
  const restored = await env.workspaces.open(copy.id, { writable: false });
  try {
    for (const [name, target] of targets)
      expect(await restored.filesystem.readlink(name)).toEqual(target);
    const stat = await restored.filesystem.stat("a-relative", { follow: false });
    expect(stat.kind).toBe("symlink");
    expect(stat.mtimeNs).toBe(linkMtime);
  } finally {
    await restored.close();
  }
  expectReleased(env);
});

test("over-long symlink targets fail with ENAMETOOLONG without losing the existing link", async () => {
  const env = memoryWorkspaces();
  const tooLong = new Uint8Array(DISKFS_SYMLINK_TARGET_MAX + 1).fill(0x79);
  const id = await populated(env, async (fs) => {
    const created = await rejection(fs.symlink(tooLong, "fresh"));
    expect((created as VfsErrnoError).errno).toBe(Errno.ENAMETOOLONG);
    expect(((await rejection(fs.stat("fresh", { follow: false }))) as VfsErrnoError).errno).toBe(
      Errno.ENOENT,
    );
    await fs.symlink("kept", "active");
    // 4000 bytes cannot fit an inline inode record: a clean errno, and "active" survives.
    const overflow = new Uint8Array(4000).fill(0x79);
    const replaced = await rejection(
      fs.replaceSymlink("active", overflow, { operation: "op-too-long", durability: "visible" }),
    );
    expect((replaced as VfsErrnoError).errno).toBe(Errno.ENAMETOOLONG);
    expect(decoder.decode(await fs.readlink("active"))).toBe("kept");
  });
  // A target the archive format allows but diskfs cannot hold leaves the import unpublished.
  const archive = archiveOf(
    [
      MANIFEST,
      ROOT,
      encodeSymlinkFrame({
        inodeId: 2n,
        parentId: 1n,
        name: encoder.encode("l"),
        metadata: META,
        target: tooLong,
      }),
    ],
    2n,
    2n,
  );
  const error = await rejection(env.workspaces.import(streamOf(archive), { name: "too-long" }));
  expect((error as VfsErrnoError).errno).toBe(Errno.ENAMETOOLONG);
  expect((await env.workspaces.list()).map((info) => info.id)).toEqual([id]);
  expect(env.drafts.size).toBe(0);
  expectReleased(env);
});

test("a long directory of NAME_MAX raw names persists across reopen and exports every entry", async () => {
  const env = memoryWorkspaces();
  const names = Array.from({ length: 384 }, (_, index) => {
    const name = new Uint8Array(255).fill(0xd8);
    name.set(encoder.encode(String(index).padStart(4, "0")));
    return name;
  });
  const id = await populated(env, async (fs) => {
    await fs.mkdir("many");
    for (const name of names)
      await writeFile(fs, concat([encoder.encode("many/"), name]), new Uint8Array());
  });
  const reopened = await env.workspaces.open(id);
  try {
    await writeFile(reopened.filesystem, "after-reopen", new Uint8Array([1, 2, 3]));
    expect((await readdirNames(reopened.filesystem, "many")).length).toBe(names.length);
  } finally {
    await reopened.close();
  }
  const archive = await exported(env.workspaces.export(id));
  const inMany = archive.entries.filter((entry) => entry.path.startsWith("/many/"));
  expect(inMany.map((entry) => bytesToHexLower(entry.name)).toSorted()).toEqual(
    names.map((name) => bytesToHexLower(name)).toSorted(),
  );
  expect(payloadOf(archive, "/after-reopen")).toEqual(new Uint8Array([1, 2, 3]));
  expect(archive.end?.entries).toBe(BigInt(names.length + 3));
  expectReleased(env);
});

test("an unsupported entry fails the export before END, after releasing earlier revisions", async () => {
  const disk = new FaultingMemoryDisk();
  const driver = await DiskfsDriver.open(disk, { formatIfEmpty: true, volumeId: "socket-source" });
  const pins = { captured: 0, released: 0 };
  const capture = driver.captureRevision.bind(driver);
  const release = driver.releaseRevision.bind(driver);
  driver.captureRevision = (context, inode) => {
    pins.captured++;
    return capture(context, inode);
  };
  driver.releaseRevision = (revision) => {
    pins.released++;
    release(revision);
  };
  try {
    const create = async (name: string, nodeKind: "file" | "socket") =>
      (
        await driver.apply(ROOT_CALLER, {
          kind: "create",
          parent: driver.rootInode,
          name: encoder.encode(name),
          nodeKind,
          mode: 0o644,
          uid: 0,
          gid: 0,
          exclusive: true,
        })
      ).inode!.ino;
    const file = await create("data", "file");
    await driver.apply(ROOT_CALLER, {
      kind: "write",
      inode: file,
      offset: 0n,
      bytes: encoder.encode("payload"),
      append: false,
    });
    await create("app.sock", "socket");
    const result = await drain(
      exportWorkspaceArchive({ driver, sourceUuid: "socket-source", commit: 1n }),
    );
    expectArchiveError(result.error, "UNSUPPORTED_ENTRY");
    expect(result.archive.kinds).not.toContain(ArchiveFrameKind.END);
    expect(pins.released).toBe(pins.captured);
  } finally {
    await driver.release();
  }
});

/* ---- Import is the untrusted boundary: malformed names, targets and order stay unpublished. ---- */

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

function archiveOf(frames: readonly Uint8Array[], entries: bigint, inodes: bigint): Uint8Array {
  const hasher = new Sha256Hasher();
  hasher.update(ARCHIVE_MAGIC);
  for (const frame of frames) hasher.update(frame);
  const end = encodeEndFrame({
    entries,
    inodes,
    logicalBytes: 0n,
    storedBytes: 0n,
    sha256: bytesToHexLower(hasher.digest()),
  });
  const parts: Uint8Array[] = [ARCHIVE_MAGIC];
  return concat(parts.concat(frames, [end]));
}

const MANIFEST = encodeManifestFrame({
  format: ARCHIVE_FORMAT_V1,
  sourceUuid: "untrusted",
  features: 0,
  commit: 1n,
});
const ROOT = encodeDirectoryFrame({
  inodeId: 1n,
  parentId: 0n,
  name: new Uint8Array(),
  metadata: { ...META, mode: 0o755 },
});

function fileFrames(name: Uint8Array): Uint8Array[] {
  return [
    encodeFileFrame({ inodeId: 2n, parentId: 1n, name, metadata: META, size: 0n }),
    encodeFileEndFrame({ inodeId: 2n, finalOffset: 0n }),
  ];
}

function rawNameFrame(kind: "file" | "directory", name: string): Uint8Array {
  const metadata =
    '{"mode":420,"uid":0,"gid":0,"atimeNs":"0","mtimeNs":"0","ctimeNs":"0","inodeSeal":false,"treeSeal":false}';
  const tail = kind === "file" ? ',"size":"0"' : "";
  return encodeFrame(
    kind === "file" ? ArchiveFrameKind.FILE : ArchiveFrameKind.DIRECTORY,
    encoder.encode(`{"inodeId":"2","parentId":"1","name":"${name}","metadata":${metadata}${tail}}`),
  );
}

const MALFORMED: readonly (readonly [string, ArchiveErrorCode, Uint8Array])[] = [
  [
    "empty name",
    "INVALID_PATH",
    archiveOf([MANIFEST, ROOT].concat(fileFrames(new Uint8Array())), 2n, 2n),
  ],
  [
    "dot",
    "INVALID_PATH",
    archiveOf([MANIFEST, ROOT].concat(fileFrames(encoder.encode("."))), 2n, 2n),
  ],
  [
    "dot-dot",
    "INVALID_PATH",
    archiveOf([MANIFEST, ROOT].concat(fileFrames(encoder.encode(".."))), 2n, 2n),
  ],
  [
    "slash",
    "INVALID_PATH",
    archiveOf([MANIFEST, ROOT].concat(fileFrames(encoder.encode("a/b"))), 2n, 2n),
  ],
  [
    "NUL",
    "INVALID_PATH",
    archiveOf([MANIFEST, ROOT].concat(fileFrames(encoder.encode("a\0b"))), 2n, 2n),
  ],
  [
    "256-byte name",
    "INVALID_PATH",
    archiveOf([MANIFEST, ROOT].concat(fileFrames(new Uint8Array(256).fill(0x61))), 2n, 2n),
  ],
  [
    "directory dot-dot",
    "INVALID_PATH",
    archiveOf([MANIFEST, ROOT, rawNameFrame("directory", "Li4")], 2n, 2n),
  ],
  [
    "padded name",
    "INVALID_CONTROL",
    archiveOf([MANIFEST, ROOT, rawNameFrame("file", "YQ==")], 2n, 2n),
  ],
  [
    "4097-byte target",
    "INVALID_PATH",
    archiveOf(
      [
        MANIFEST,
        ROOT,
        encodeSymlinkFrame({
          inodeId: 2n,
          parentId: 1n,
          name: encoder.encode("l"),
          metadata: META,
          target: new Uint8Array(4097).fill(0x78),
        }),
      ],
      2n,
      2n,
    ),
  ],
  [
    "NUL target",
    "INVALID_PATH",
    archiveOf(
      [
        MANIFEST,
        ROOT,
        encodeSymlinkFrame({
          inodeId: 2n,
          parentId: 1n,
          name: encoder.encode("l"),
          metadata: META,
          target: encoder.encode("a\0b"),
        }),
      ],
      2n,
      2n,
    ),
  ],
  [
    "missing root",
    "INVALID_ORDER",
    archiveOf([MANIFEST].concat(fileFrames(encoder.encode("orphan"))), 1n, 1n),
  ],
  [
    "duplicate name",
    "INVALID_PATH",
    archiveOf(
      [MANIFEST, ROOT].concat(fileFrames(encoder.encode("twin")), [
        encodeFileFrame({
          inodeId: 3n,
          parentId: 1n,
          name: encoder.encode("twin"),
          metadata: META,
          size: 0n,
        }),
        encodeFileEndFrame({ inodeId: 3n, finalOffset: 0n }),
      ]),
      3n,
      3n,
    ),
  ],
];

for (const [label, code, bytes] of MALFORMED) {
  test(`import refuses ${label} with ${code} and publishes nothing`, async () => {
    const env = memoryWorkspaces();
    const error = await rejection(env.workspaces.import(streamOf(bytes), { name: label }));
    expectArchiveError(error, code);
    expect(await env.workspaces.list()).toEqual([]);
    expect(env.drafts.size).toBe(0);
    expect(env.leased.size).toBe(0);
  });
}
