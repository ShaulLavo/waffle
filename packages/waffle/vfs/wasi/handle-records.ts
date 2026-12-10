import type { FileStat } from "../../core/filesystem.js";
import type { GenerationStep, SlotDescription } from "../kernel/ofd.js";
import type { PathStat } from "../types.js";
import { objectFreeze } from "../../proc/intrinsics/core.js";

/** What a guest-visible handle stands for: an open OFD, a lazily resolved path, or a parent directory. */
export type HandleRecord =
  | {
      kind: "open";
      fd: number;
      slotIncarnation?: number;
      /** The slot's description as the open that created it reported. */
      description?: SlotDescription;
      /** The slot generation step this handle's latest `F_SETFD`/`F_SETFL` made. */
      flagStep?: GenerationStep;
      refCount: number;
      nodeKind: FileStat["kind"];
      cachedStat?: PathStat;
      cachedEpoch: number;
      /**
       * The endpoint reference the kernel holds for this lane (a pipe end's ring or a terminal's
       * hold): released here only when the kernel says a close of this record's slot was the
       * process's last and nothing pins it.
       */
      endpointHold?: () => void;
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

export const CachedStatKind = objectFreeze({
  STAT: "stat",
  ENOENT: "enoent",
} as const);

export type CachedStatAt =
  | { readonly kind: typeof CachedStatKind.STAT; readonly stat: PathStat }
  | { readonly kind: typeof CachedStatKind.ENOENT; readonly parentExists: boolean };
