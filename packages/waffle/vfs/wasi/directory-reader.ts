import { FilesystemError } from "../../core/filesystem.js";
import { decodeDirectoryEntries } from "../transport/codec.js";
import type { VfsGuestClient } from "../transport/guest-client.js";
import { READDIR_HAS_MORE_BIT, VfsOpcode } from "../transport/lane-layout.js";
import type { DirectoryEntry as VfsDirectoryEntry } from "../types.js";
import { pushDirent, takeDirents, type DirCursor } from "./adapter-helpers.js";
import { encodeWasiDirents, posixToWasiErrno, type WasiDirent } from "./errno-map.js";
import type { LookupCaches } from "./lookup-caches.js";

const DOT = new Uint8Array([46]);
const DOT_DOT = new Uint8Array([46, 46]);
/** The most entries one `READDIR_FD` request asks for. */
const PAGE_ENTRIES = 256;
/** The smallest Preview 1 dirent record: a 24-byte header and a one-byte name. */
const MIN_DIRENT_BYTES = 25;

/** The inode numbers of a directory's `.` and `..`. */
export interface DotInodes {
  readonly self: bigint;
  readonly parent: bigint;
}

/**
 * Reads directories for the Preview 1 adapter: whole listings through the lookup caches, and
 * `fd_readdir` pages. A descriptor scope keeps one cursor, whose cookies past `..` name the entry
 * they follow, so deleting or adding an earlier entry mid-scan neither skips nor repeats one.
 */
export class DirectoryReader {
  private readonly cursors = new Map<number, DirCursor>();

  constructor(
    private readonly client: VfsGuestClient,
    private readonly lookups: LookupCaches,
  ) {}

  /** Every entry of directory `fd`, opened in descriptor scope `scope`. */
  entries(fd: number, scope: number | undefined): VfsDirectoryEntry[] {
    const epoch = this.lookups.sync();
    const hit = this.lookups.readdirHit(scope, epoch);
    if (hit) return hit;
    const out: VfsDirectoryEntry[] = [];
    let afterName: Uint8Array | undefined;
    for (;;) {
      const page = this.readPage(fd, afterName, PAGE_ENTRIES);
      for (const entry of page.entries) out.push(entry);
      if (!page.hasMore || page.entries.length === 0) break;
      afterName = page.entries[page.entries.length - 1]!.name;
    }
    this.lookups.keepReaddir(scope, out, epoch);
    return out;
  }

  /**
   * The Preview 1 dirents after `cookie` that fit `byteLength`, fetching only as many entries as
   * they can hold. `dots` is asked only when the page starts before `..`.
   */
  page(
    fd: number,
    scope: number,
    cookie: bigint,
    byteLength: number,
    dots: () => DotInodes,
  ): Uint8Array {
    if (byteLength <= 0) return new Uint8Array(0);
    const records: WasiDirent[] = [];
    let room = byteLength;
    if (cookie < 2n) {
      const inodes = dots();
      if (cookie < 1n) room -= pushDirent(records, 1n, inodes.self, DOT);
      if (room > 0) room -= pushDirent(records, 2n, inodes.parent, DOT_DOT);
    }
    if (room > 0) this.appendDirents(fd, scope, cookie, room, records);
    return encodeWasiDirents(records, byteLength);
  }

  /** Descriptor scope `scope` closed: its cookies name nothing now. */
  forget(scope: number): void {
    this.cursors.delete(scope);
  }

  /** Entries after `cookie`, fetched in pages just large enough to fill `room` bytes. */
  private appendDirents(
    fd: number,
    scope: number,
    cookie: bigint,
    room: number,
    records: WasiDirent[],
  ): void {
    const cursor = this.cursor(scope);
    let after = cookie < 3n ? undefined : cursor.names.get(cookie);
    if (cookie >= 3n && after === undefined) throw new FilesystemError(28, "Unknown dir cookie");
    for (;;) {
      const wanted = Math.min(PAGE_ENTRIES, Math.ceil(room / MIN_DIRENT_BYTES) + 1);
      const page = this.readPage(fd, after, wanted);
      room = takeDirents(cursor, page.entries, room, records);
      if (room <= 0 || !page.hasMore || page.entries.length === 0) return;
      after = page.entries[page.entries.length - 1]!.name;
    }
  }

  /** Scope 0 is an untracked descriptor: its cursor lives for one page only. */
  private cursor(scope: number): DirCursor {
    let cursor = this.cursors.get(scope);
    if (cursor) return cursor;
    cursor = { names: new Map(), cookies: new Map(), next: 3n };
    if (scope !== 0) this.cursors.set(scope, cursor);
    return cursor;
  }

  private readPage(
    fd: number,
    afterName: Uint8Array | undefined,
    limit: number,
  ): { readonly entries: readonly VfsDirectoryEntry[]; readonly hasMore: boolean } {
    const payload = afterName ?? new Uint8Array(0);
    const reply = this.client.invokeSync(
      VfsOpcode.READDIR_FD,
      0,
      BigInt(fd),
      BigInt(limit),
      BigInt(payload.byteLength),
      payload,
    );
    if (reply.errno !== 0) throw new FilesystemError(posixToWasiErrno(reply.errno));
    const hasMore = (reply.res & READDIR_HAS_MORE_BIT) !== 0n;
    return { entries: decodeDirectoryEntries(reply.payload), hasMore };
  }
}
