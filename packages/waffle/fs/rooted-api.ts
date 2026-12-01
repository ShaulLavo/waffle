import { FilesystemError } from "../core/filesystem.js";
import type { DurableWriteReceipt } from "./durable-write.js";
import {
  decodeRootedRead,
  ERRNO_STALE_DIR,
  isFilesystemVersion,
  type FilesystemNodeId,
  type FilesystemVersion,
  type RootedFileSnapshot,
  type RootedFilesystemBinding,
  type RootedRequireDir,
} from "./rooted.js";

export type { FilesystemVersion } from "./rooted.js";

export interface StatOptions {
  /** Follow the final symbolic link. Defaults to true. */
  readonly follow?: boolean;
}

/** Metadata for one path without reading file bytes or enumerating children. */
export interface PathStat {
  readonly kind: "file" | "dir" | "socket" | "symlink";
  readonly size: number;
  readonly ino: number;
  /** Times in whole milliseconds since 1970. */
  readonly mtime: number;
  readonly ctime: number;
  readonly atime: number;
  readonly mode: number;
  readonly nlink: number;
  readonly target?: string;
}

/** @public Metadata and the exact revision and node identity of the named entry. */
export interface RootedPathStat extends PathStat {
  readonly version: FilesystemVersion;
  readonly nodeId: FilesystemNodeId;
}

/** @public Atomic directory and symlink-creation guards for rooted mutations. */
export interface RootedMutationOptions {
  /** Require this relative directory path (`.` for the bound root) to still resolve to the exact directory node. */
  readonly requireDir?: RootedRequireDir;
  /** Reject with `symbolic-link` if the nearest existing directory where the first missing entry would be created or linked is a symlink. */
  readonly noCreateInSymlink?: boolean;
}

/** @public Conditions the owner checks before replacing a file. */
export interface RootedWriteOptions extends RootedMutationOptions {
  /** Follow a final symbolic link that stays inside the root. Defaults to false. */
  readonly follow?: boolean;
  /** Create only if the name is free. Incompatible with ifVersion. */
  readonly exclusive?: boolean;
  /** Replace an existing file only if this exact revision still names it. */
  readonly ifVersion?: FilesystemVersion;
  /** Replace only a regular file of this exact byte size. */
  readonly ifSize?: number;
  /** Replace only a regular file with a single directory entry. */
  readonly ifSingleLink?: boolean;
}

export interface RootedFilesystem {
  readonly path: string;
  stat(path: string, options?: StatOptions): Promise<RootedPathStat | undefined>;
  readFile(path: string, options?: StatOptions): Promise<RootedFileSnapshot | undefined>;
  mkdirp(path: string, options?: RootedMutationOptions): Promise<void>;
  writeFile(
    path: string,
    data: string | Uint8Array,
    options?: RootedWriteOptions,
  ): Promise<FilesystemVersion>;
  /** Commit the exact rooted mutation to persistent storage and return its revision. */
  writeFileDurable(
    path: string,
    data: string | Uint8Array,
    options?: RootedWriteOptions,
  ): Promise<RootedDurableWriteReceipt>;
  /** Unlink the final name itself. Recursively remove directories. */
  remove(path: string, condition?: { readonly ifVersion: FilesystemVersion }): Promise<boolean>;
  /** Rename the final name itself and reject an occupied destination. */
  move(from: string, to: string, options?: RootedMutationOptions): Promise<void>;
}

/** @public Proof of the durable generation and the file revision it committed. */
export type RootedDurableWriteReceipt = DurableWriteReceipt & {
  readonly version: FilesystemVersion;
};

const rootedErrors = {
  2: "permission-denied",
  20: "exists",
  28: "invalid-path",
  31: "not-file",
  32: "symbolic-link",
  44: "missing",
  54: "not-directory",
  [ERRNO_STALE_DIR]: "stale-dir",
  63: "outside-root",
  72: "conflict",
  76: "stale-root",
} as const;

export type RootedFilesystemErrorCode = (typeof rootedErrors)[keyof typeof rootedErrors];
const errorCodes: Partial<Record<number, RootedFilesystemErrorCode>> = rootedErrors;

export class RootedFilesystemError extends Error {
  constructor(
    readonly code: RootedFilesystemErrorCode,
    cause: FilesystemError,
  ) {
    super(`Rooted filesystem operation failed: ${code}`, { cause });
    this.name = "RootedFilesystemError";
  }
}

export async function rootedResult<T>(action: () => Promise<T>): Promise<T> {
  try {
    return await action();
  } catch (error) {
    if (error instanceof FilesystemError) {
      const code = errorCodes[error.errno];
      if (code) throw new RootedFilesystemError(code, error);
    }
    throw error;
  }
}

type Request = <T>(operation: string, args: unknown[], bytes?: Uint8Array) => Promise<T>;

function writeArguments(
  path: string,
  binding: RootedFilesystemBinding,
  options?: RootedWriteOptions,
): unknown[] {
  return [
    path,
    false,
    options?.exclusive === true,
    binding,
    options?.follow === true,
    options?.ifVersion,
    options?.ifSize,
    options?.ifSingleLink === true,
    options?.requireDir,
    options?.noCreateInSymlink === true,
  ];
}

function writeBytes(data: string | Uint8Array): Uint8Array {
  return typeof data === "string" ? new TextEncoder().encode(data) : new Uint8Array(data);
}

export function rootedFilesystem(
  binding: RootedFilesystemBinding,
  request: Request,
  mutate: Request,
  durable: (args: unknown[], bytes: Uint8Array) => Promise<DurableWriteReceipt>,
): RootedFilesystem {
  const filesystem: RootedFilesystem = {
    path: binding.path,
    stat: (path, options) =>
      rootedResult(() => request("rootedStat", [binding, path, options?.follow !== false])),
    readFile: (path, options) =>
      rootedResult(async () => {
        const frame = await request<Uint8Array | undefined>("rootedReadFile", [
          binding,
          path,
          options?.follow !== false,
        ]);
        return frame === undefined ? undefined : decodeRootedRead(frame);
      }),
    mkdirp: (path, options) =>
      rootedResult(async () => {
        await mutate("mkdirp", [
          path,
          binding,
          options?.requireDir,
          options?.noCreateInSymlink === true,
        ]);
      }),
    writeFile: (path, data, options) =>
      rootedResult(() =>
        mutate("writeFile", writeArguments(path, binding, options), writeBytes(data)),
      ),
    writeFileDurable: (path, data, options) =>
      rootedResult(async () => {
        const receipt = await durable(writeArguments(path, binding, options), writeBytes(data));
        if (receipt.version === undefined)
          throw new FilesystemError(29, "missing durable file version");
        return { ...receipt, version: receipt.version };
      }),
    remove: (path, condition) =>
      rootedResult(() => {
        const version = condition?.ifVersion;
        if (condition !== undefined && !isFilesystemVersion(version)) throw new FilesystemError(28);
        return mutate("remove", [path, false, binding, version]);
      }),
    move: (from, to, options) =>
      rootedResult(async () => {
        const errno = await mutate("move", [
          from,
          to,
          binding,
          options?.requireDir,
          options?.noCreateInSymlink === true,
        ]);
        if (typeof errno === "number" && errno) throw new FilesystemError(errno);
      }),
  };
  return Object.freeze(filesystem);
}
