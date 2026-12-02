import type { CallerContext, DirectoryEntry } from "../types.js";

export class UnsupportedFormatError extends Error {
  override readonly name = "UnsupportedFormatError";
  readonly code = "UNSUPPORTED_FORMAT" as const;

  constructor(message = "Workspace uses an unsupported legacy storage format") {
    super(message);
  }
}

export interface KernelWorkerMountConfig {
  readonly at: string;
  readonly type: "tmpfs" | "diskfs" | "procfs" | "devfs";
  readonly workspace?: string;
  readonly backend?: "opfs" | "indexeddb";
  readonly readOnly?: boolean;
  readonly maxBytes?: number;
  readonly rootMode?: number;
  readonly createMountPoint?: boolean;
  readonly allowSharedMapping?: boolean;
  readonly opfsPort?: MessagePort;
}

export interface KernelWorkerInitConfig {
  readonly mounts: readonly KernelWorkerMountConfig[];
  readonly opfsIoWorkerUrl?: string;
  readonly machineId?: string;
  readonly onBusy?: "error" | "wait";
}

export interface AdmittedGuestLane {
  readonly laneId: number;
  readonly pid: number;
  readonly sab: SharedArrayBuffer;
  readonly doorbellPort: MessagePort;
  readonly ownerEpoch: number;
  readonly caller: CallerContext;
}

export type KernelWorkerRequest =
  | { readonly id: number; readonly type: "init"; readonly config: KernelWorkerInitConfig }
  | {
      readonly id: number;
      readonly type: "admitLane";
      readonly pid: number;
      readonly caller?: CallerContext;
    }
  | {
      readonly id: number;
      readonly type: "attachLane";
      readonly laneId: number;
      readonly pid: number;
      readonly sab: SharedArrayBuffer;
      readonly doorbellPort: MessagePort;
      readonly caller?: CallerContext;
    }
  | { readonly id: number; readonly type: "detachLane"; readonly laneId: number }
  | { readonly id: number; readonly type: "exitProcess"; readonly pid: number }
  | { readonly id: number; readonly type: "stat"; readonly path: string; readonly follow?: boolean }
  | {
      readonly id: number;
      readonly type: "readFile";
      readonly path: string;
      readonly maxBytes?: number;
    }
  | {
      readonly id: number;
      readonly type: "writeFile";
      readonly path: string;
      readonly bytes: Uint8Array;
      readonly durable?: boolean;
      readonly exclusive?: boolean;
      readonly mode?: number;
    }
  | {
      readonly id: number;
      readonly type: "mkdir";
      readonly path: string;
      readonly recursive?: boolean;
      readonly mode?: number;
    }
  | { readonly id: number; readonly type: "unlink"; readonly path: string }
  | { readonly id: number; readonly type: "rmdir"; readonly path: string }
  | {
      readonly id: number;
      readonly type: "remove";
      readonly path: string;
      readonly recursive?: boolean;
      readonly ifContent?: Uint8Array;
    }
  | { readonly id: number; readonly type: "rename"; readonly from: string; readonly to: string }
  | { readonly id: number; readonly type: "readdir"; readonly path: string }
  | { readonly id: number; readonly type: "listFiles"; readonly path: string }
  | { readonly id: number; readonly type: "readlink"; readonly path: string }
  | { readonly id: number; readonly type: "resolvePath"; readonly path: string }
  | {
      readonly id: number;
      readonly type: "symlink";
      readonly target: string;
      readonly path: string;
    }
  | {
      readonly id: number;
      readonly type: "watchOpen";
      readonly path: string;
      readonly recursive?: boolean;
    }
  | { readonly id: number; readonly type: "watchClose"; readonly watchId: number }
  | { readonly id: number; readonly type: "discardFd"; readonly transferId: bigint }
  | {
      readonly id: number;
      readonly type: "readExportedFd";
      readonly transferId: bigint;
      readonly offset: bigint;
      readonly length: number;
    }
  | {
      readonly id: number;
      readonly type: "writeExportedFd";
      readonly transferId: bigint;
      readonly offset: bigint;
      readonly bytes: Uint8Array;
      readonly append: boolean;
    }
  | { readonly id: number; readonly type: "bindSocketPath"; readonly path: string }
  | { readonly id: number; readonly type: "connectSocketPath"; readonly path: string }
  | {
      readonly id: number;
      readonly type: "unbindSocketPath";
      readonly path: string;
      readonly expectedIno?: number;
    }
  | { readonly id: number; readonly type: "openDirHandle"; readonly path: string }
  | { readonly id: number; readonly type: "closeDirHandle"; readonly handle: number }
  | {
      readonly id: number;
      readonly type: "openSocketScope";
      readonly pid: number;
      readonly dirHandle: number;
      readonly caller: CallerContext;
    }
  | {
      readonly id: number;
      readonly type: "scopeBindSocket";
      readonly scopeId: number;
      readonly path: string;
    }
  | {
      readonly id: number;
      readonly type: "scopeConnectSocket";
      readonly scopeId: number;
      readonly path: string;
    }
  | {
      readonly id: number;
      readonly type: "scopeUnbindSocket";
      readonly scopeId: number;
      readonly bindingId: number;
      readonly unlink: boolean;
    }
  | { readonly id: number; readonly type: "closeSocketScope"; readonly scopeId: number }
  | { readonly id: number; readonly type: "sync" }
  | { readonly id: number; readonly type: "dispose" };

export interface HostWatchNotification {
  readonly type: "watch-event";
  readonly watchId: number;
  readonly kind: "events" | "overflow" | "closed";
  readonly events: readonly {
    readonly type: "change" | "rename";
    readonly name: string | null;
  }[];
}

export type KernelWorkerResponse =
  | { readonly id: number; readonly ok: true; readonly result?: unknown }
  | {
      readonly id: number;
      readonly ok: false;
      readonly errno?: number;
      readonly code?: string;
      readonly message: string;
    };

/** Canonical name of an absolute path, walked without following its final symlink. */
export type HostResolvedPath = { readonly path: string } & (
  | { readonly kind: "file" | "dir" | "socket" }
  | { readonly kind: "symlink"; readonly target: string }
);

export interface SerializedDirectoryEntry {
  readonly name: string;
  readonly ino: bigint;
  readonly kind: DirectoryEntry["kind"];
}
