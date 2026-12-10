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
  /** The first incarnation scope the child made. */
  readonly firstScope: number;
  readonly preopens: ReadonlyMap<string, FileHandle>;
  readonly incarnations: ReadonlyMap<number, number>;
}

/** Replace every entry of `target` with the entries of `source`. */
export function restoreMap<K, V>(target: Map<K, V>, source: ReadonlyMap<K, V>): void {
  target.clear();
  for (const [key, value] of source) target.set(key, value);
}

/**
 * Evict the oldest handles of `queue` at or above `floor` while more than `limit` of them remain.
 * Handles below `floor` are a fork parent's: they stay queued, in order, for the parent to evict.
 */
export function evictQueued(
  queue: FileHandle[],
  floor: FileHandle,
  limit: number,
  evict: (handle: FileHandle) => void,
): void {
  if (floor === 0) {
    while (queue.length > limit) evict(queue.shift()!);
    return;
  }
  let own = 0;
  for (const handle of queue) if (handle >= floor) own++;
  for (let index = 0; own > limit && index < queue.length;) {
    const handle = queue[index]!;
    if (handle < floor) {
      index++;
      continue;
    }
    queue.splice(index, 1);
    own--;
    evict(handle);
  }
}

/** Remove every handle at or above `floor` from `queue`, keeping the order of the rest. */
export function dropQueuedFrom(queue: FileHandle[], floor: FileHandle): void {
  let kept = 0;
  for (const handle of queue) if (handle < floor) queue[kept++] = handle;
  queue.length = kept;
}
