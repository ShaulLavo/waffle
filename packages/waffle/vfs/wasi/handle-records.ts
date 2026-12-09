import type { FileStat } from "../../core/filesystem.js";
import type { SlotDescription } from "../kernel/ofd.js";
import type { PathStat } from "../types.js";

/** What a guest-visible handle stands for: an open OFD, a lazily resolved path, or a parent directory. */
export type HandleRecord =
  | {
      kind: "open";
      fd: number;
      slotIncarnation?: number;
      /** The slot's description as the open that created it reported. */
      description?: SlotDescription;
      refCount: number;
      nodeKind: FileStat["kind"];
      cachedStat?: PathStat;
      cachedEpoch: number;
    }
  | {
      kind: "transient";
      dirFd: number;
      relPath: string;
      follow: boolean;
      rooted: boolean;
      stat: PathStat;
      epoch: number;
    }
  | {
      kind: "parent";
      dirFd: number;
      relPath: string;
      rooted: boolean;
      readonly forRead?: true;
    };

export const CachedStatKind = {
  STAT: "stat",
  ENOENT: "enoent",
} as const;

export type CachedStatAt =
  | { readonly kind: typeof CachedStatKind.STAT; readonly stat: PathStat }
  | { readonly kind: typeof CachedStatKind.ENOENT; readonly parentExists: boolean };
