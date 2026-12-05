import type { FileStat } from "../core/filesystem.ts";

export const THREAD_TERMINAL_SIGNAL_BYTES = Int32Array.BYTES_PER_ELEMENT;

export type ThreadKey = Readonly<{ directory: string; pid: number; tid: number }>;
export type CallKey = Readonly<{ thread: ThreadKey; sequence: number }>;
export type GuestSpan = Readonly<{ address: number; length: number }>;
export type ThreadOperation =
  | { kind: "read" | "write"; fd: number; spans: readonly GuestSpan[]; position?: number }
  | { kind: "seek"; fd: number; offset: number; whence: "set" | "current" | "end" }
  | { kind: "tell" | "stat" | "fdstat" | "close"; fd: number }
  | { kind: "umask"; mask: number };
export interface ThreadDescriptorStat {
  readonly filetype: number;
  readonly flags: number;
  readonly rightsBase: bigint;
  readonly rightsInheriting: bigint;
}
/** The stat of a descriptor with no inode: a pipe, terminal or socket stream. */
interface ThreadStreamStat {
  /** Preview 1 filetype. */
  readonly stream: number;
}
export type ThreadResult =
  | { kind: "ok"; value: number | FileStat | ThreadDescriptorStat | ThreadStreamStat }
  | { kind: "error"; errno: number };
