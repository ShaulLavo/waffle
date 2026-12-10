import type { VfsGuestClient } from "../transport/guest-client.js";
import { NAMESPACE_EPOCH_DISABLED, ProbeStatus, ReplyFlagBit } from "../transport/lane-layout.js";
import type { DirectoryEntry as VfsDirectoryEntry } from "../types.js";
import { ScopedCache } from "./adapter-helpers.js";
import { FileContentCache } from "./file-content-cache.js";
import type { CachedStatAt } from "./handle-records.js";

const MAX_STAT_CACHE = 4096;
const MAX_READDIR_CACHE = 128;
const MAX_PATH_STR_CACHE = 1024;

/** The reply fields that say whether a lookup answer may be cached. */
interface CacheableReply {
  readonly replyFlags: number;
  readonly replyEpoch: number;
}

function probeKey(rooted: boolean, path: string): string {
  return `${rooted ? 1 : 0}:${path}`;
}

/**
 * The adapter's path lookup caches. Every entry is valid for one namespace epoch: a change to the
 * namespace advances the epoch and empties them all. Directory-relative entries are keyed by the
 * directory's incarnation scope, never its kernel fd, because the kernel hands a closed
 * directory's number to the next open.
 */
export class LookupCaches {
  private epoch = NAMESPACE_EPOCH_DISABLED;
  readonly stat = new ScopedCache<CachedStatAt>(MAX_STAT_CACHE);
  readonly realpath = new ScopedCache<string>(MAX_PATH_STR_CACHE);
  readonly readlink = new ScopedCache<string>(MAX_PATH_STR_CACHE);
  readonly fileContent = new FileContentCache();
  private readonly probe = new ScopedCache<number>(MAX_STAT_CACHE);
  private readonly readdir = new Map<number, VfsDirectoryEntry[]>();

  constructor(private readonly client: Pick<VfsGuestClient, "currentNamespaceEpoch">) {}

  /** Empty the caches if the namespace moved on, and return the epoch lookups now run at. */
  sync(): number {
    const epoch = this.client.currentNamespaceEpoch;
    if (epoch !== this.epoch) this.clear(epoch);
    return epoch;
  }

  /** `epoch` is a cacheable epoch the namespace is still at. */
  current(epoch: number): boolean {
    return epoch !== NAMESPACE_EPOCH_DISABLED && this.client.currentNamespaceEpoch === epoch;
  }

  /** The kernel marked `reply` cacheable at the epoch the namespace is still at. */
  cacheable(reply: CacheableReply): boolean {
    return (reply.replyFlags & ReplyFlagBit.CACHEABLE) !== 0 && this.current(reply.replyEpoch);
  }

  /** The entry for `key` in `scope`, if it was stored at the still-current `epoch`. */
  hit<V>(cache: ScopedCache<V>, scope: number | undefined, key: string, epoch: number) {
    if (epoch === NAMESPACE_EPOCH_DISABLED) return undefined;
    const value = cache.get(scope, key);
    return value !== undefined && this.client.currentNamespaceEpoch === epoch ? value : undefined;
  }

  /** Store `value` if the namespace is still at the `epoch` it was looked up at. */
  keep<V>(cache: ScopedCache<V>, scope: number | undefined, key: string, value: V, epoch: number) {
    if (this.current(epoch)) cache.set(scope, key, value);
  }

  /** Store a stat answer the kernel marked cacheable at `epoch`. */
  putStat(scope: number | undefined, key: string, value: CachedStatAt, epoch: number): void {
    if (epoch !== this.epoch) this.clear(epoch);
    this.stat.set(scope, key, value);
  }

  /**
   * The index of the first path with `wantedStatus`, `-1` if every path is cached with another
   * status, or `undefined` if any path before a match is not cached.
   */
  probeHit(
    scope: number | undefined,
    paths: readonly string[],
    wantedStatus: number,
    rooted: boolean,
  ): number | undefined {
    for (let i = 0; i < paths.length; i++) {
      const status = this.probe.get(scope, probeKey(rooted, paths[i]!));
      if (status === undefined) return undefined;
      if (status === wantedStatus) return i;
    }
    return -1;
  }

  storeProbes(
    scope: number | undefined,
    paths: readonly string[],
    statuses: Uint8Array,
    epoch: number,
    rooted: boolean,
  ): void {
    if (epoch !== this.epoch) this.clear(epoch);
    for (let i = 0; i < statuses.byteLength && i < paths.length; i++) {
      const status = statuses[i]!;
      if (status !== ProbeStatus.ERROR) this.probe.set(scope, probeKey(rooted, paths[i]!), status);
    }
  }

  readdirHit(scope: number | undefined, epoch: number): VfsDirectoryEntry[] | undefined {
    if (scope === undefined || epoch === NAMESPACE_EPOCH_DISABLED) return undefined;
    const hit = this.readdir.get(scope);
    return hit && this.client.currentNamespaceEpoch === epoch ? hit : undefined;
  }

  keepReaddir(scope: number | undefined, entries: VfsDirectoryEntry[], epoch: number): void {
    if (scope === undefined || !this.current(epoch)) return;
    if (this.readdir.size >= MAX_READDIR_CACHE) this.readdir.clear();
    this.readdir.set(scope, entries);
  }

  /** Forget every directory-relative entry of a closed directory's incarnation. */
  dropScope(scope: number): void {
    this.stat.drop(scope);
    this.probe.drop(scope);
    this.realpath.drop(scope);
    this.readlink.drop(scope);
    this.readdir.delete(scope);
  }

  private clear(epoch: number): void {
    this.stat.clear();
    this.probe.clear();
    this.readdir.clear();
    this.realpath.clear();
    this.readlink.clear();
    this.fileContent.clear();
    this.epoch = epoch;
  }
}
