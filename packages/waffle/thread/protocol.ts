import type { FilestatFields } from "../core/wasi/filestat.ts";

import { objectFreeze } from "../proc/intrinsics/core.ts";

/** The `kind` of each command the owner posts to a thread guest Worker. */
export const GuestCommand = objectFreeze({ ENTER: "enter", CLOSE: "close" } as const);

export const THREAD_TERMINAL_SIGNAL_BYTES = Int32Array.BYTES_PER_ELEMENT;

export type ThreadKey = Readonly<{ directory: string; pid: number; tid: number }>;
export type CallKey = Readonly<{ thread: ThreadKey; sequence: number }>;
export type GuestSpan = Readonly<{ address: number; length: number }>;
/** Request kinds a guest thread sends over its lane; `Spawn` is the only one without a descriptor. */
export const ThreadOp = {
  Read: "read",
  Write: "write",
  Seek: "seek",
  Tell: "tell",
  Stat: "stat",
  FdStat: "fdstat",
  Close: "close",
  Spawn: "spawn",
} as const;
export type ThreadOperation =
  | {
      kind: typeof ThreadOp.Read | typeof ThreadOp.Write;
      fd: number;
      spans: readonly GuestSpan[];
      position?: number;
    }
  | {
      kind: typeof ThreadOp.Seek;
      fd: number;
      offset: number | bigint;
      whence: "set" | "current" | "end";
    }
  | {
      kind:
        | typeof ThreadOp.Tell
        | typeof ThreadOp.Stat
        | typeof ThreadOp.FdStat
        | typeof ThreadOp.Close;
      fd: number;
    };
export interface ThreadDescriptorStat {
  readonly filetype: number;
  readonly flags: number;
  readonly rightsBase: bigint;
  readonly rightsInheriting: bigint;
}
/** An inode's stat, with the Preview 1 filetype the service worked out as the main thread does. */
interface ThreadInodeStat extends FilestatFields {
  readonly inodeType: number;
}
/** The stat of a descriptor with no inode: a pipe, terminal or socket stream. */
interface ThreadStreamStat {
  /** Preview 1 filetype. */
  readonly stream: number;
}
/** Whether a thread filesystem call succeeded with a value or failed with an errno. */
export const ThreadResultKind = objectFreeze({ OK: "ok", ERROR: "error" } as const);

export type ThreadResult =
  | {
      kind: typeof ThreadResultKind.OK;
      value: number | bigint | ThreadInodeStat | ThreadDescriptorStat | ThreadStreamStat;
    }
  | { kind: typeof ThreadResultKind.ERROR; errno: number };
