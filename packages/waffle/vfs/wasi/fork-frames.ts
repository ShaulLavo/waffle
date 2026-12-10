import type { FileHandle } from "../../core/filesystem.js";

/**
 * What a Phase 1 fork child sets aside of its parent's adapter state. The child runs in its
 * parent's realm on a copy of the parent's kernel table, so it can close or reuse any guest number
 * a parent record names: parent records are read-only there, and the parent's caches come back
 * when the child exits.
 */
export interface ForkFrame {
  /** The first handle the child made: every record below it is the parent's. */
  readonly mark: FileHandle;
  /**
   * How many transient handles the parent had queued. Handles join the queue as they are made, so
   * the parent's are its first `queued` entries, and the child evicts only the ones after them.
   */
  readonly queued: number;
  /** The first incarnation scope the child made. */
  readonly firstScope: number;
  readonly preopens: ReadonlyMap<string, FileHandle>;
  readonly incarnations: ReadonlyMap<number, number>;
}

/** Outside a fork child every queued handle is the realm's own. */
const NO_PARENT_QUEUED = 0;

/** Replace every entry of `target` with the entries of `source`. */
export function restoreMap<K, V>(target: Map<K, V>, source: ReadonlyMap<K, V>): void {
  target.clear();
  for (const [key, value] of source) target.set(key, value);
}

/** How many of the transient queue's first handles belong to the innermost fork child's parent. */
export function parentQueued(frames: readonly ForkFrame[]): number {
  return frames[frames.length - 1]?.queued ?? NO_PARENT_QUEUED;
}

/**
 * Evict the oldest handles of `queue` after its first `kept` while more than `limit` of them
 * remain. The first `kept` are a fork parent's: they stay queued, in order, for the parent to evict.
 */
export function evictQueued(
  queue: FileHandle[],
  kept: number,
  limit: number,
  evict: (handle: FileHandle) => void,
): void {
  if (kept === NO_PARENT_QUEUED) {
    while (queue.length > limit) evict(queue.shift()!);
    return;
  }
  while (queue.length - kept > limit) evict(queue.splice(kept, 1)[0]!);
}
