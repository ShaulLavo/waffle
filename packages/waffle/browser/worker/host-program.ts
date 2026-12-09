import { EIO, ENOENT, ENOTCAPABLE } from "../../core/control/errno.js";
import { allocateHostProgramMemory } from "../../memory/control.js";
import {
  DataViewConstructor,
  Uint8ArrayConstructor,
  dataViewGetUint32,
  dataViewSetUint32,
  typedArrayLength,
  typedArraySet,
  typedArraySubarray,
  wasmMemoryBuffer,
} from "../../proc/intrinsics.ts";
import type { RuntimeWorkerRequest, WorkerBindingsContext } from "../worker.js";
import { NodeKinds } from "../../core/node-kinds.js";

/** A Waffle-authored program that runs in the process worker in place of request.module: the
 * same admission, pid, descriptors, filesystem identity, signals and exit path, with no guest
 * instance. Its I/O goes through preview1 fd_write on a private two-page memory. */
export interface HostProgramContext<
  R extends RuntimeWorkerRequest = RuntimeWorkerRequest,
> extends WorkerBindingsContext<R> {
  /** The process's working directory at admission. */
  readonly cwd: string;
  /** Writes every byte with preview1 fd semantics, blocking on pipe backpressure. Returns
   * bytes.length or a negative WASI errno; broken pipe/socket writes raise mask-aware SIGPIPE. */
  write(fd: number, bytes: Uint8Array): number;
  /** Resolves a path against cwd and the root preopen, following symlinks, and retains the
   * node. The caller releases handle through fs.release. Returns a negative WASI errno. */
  open(path: string): HostOpenFile | number;
}

interface HostOpenFile {
  readonly handle: number;
  readonly kind: "file" | "directory";
  readonly size: number;
}

// Iovec and nwritten in the first page, payload in the second.
const HOST_PAYLOAD = 65536;

/** Binds the private memory and commits process entry; the caller runs the program next. */
export function hostProgramContext<R extends RuntimeWorkerRequest>(
  context: WorkerBindingsContext<R>,
  bindMemory: (memory: WebAssembly.Memory) => void,
  enter: () => void,
): HostProgramContext<R> {
  const { wasi, fs, checkActive } = context;
  const cwd = context.request.runtimeProcess?.cwd ?? "/";
  const memory = allocateHostProgramMemory(context.request.controlGrant);
  bindMemory(memory);
  enter();
  const buffer = wasmMemoryBuffer(memory);
  const view = new DataViewConstructor(buffer);
  const payload = new Uint8ArrayConstructor(buffer, HOST_PAYLOAD, HOST_PAYLOAD);
  const write = (fd: number, bytes: Uint8Array): number => {
    const length = typedArrayLength(bytes);
    for (let offset = 0; offset < length;) {
      checkActive();
      const count = Math.min(HOST_PAYLOAD, length - offset);
      typedArraySet(payload, typedArraySubarray(bytes, offset, offset + count));
      dataViewSetUint32(view, 0, HOST_PAYLOAD, true);
      dataViewSetUint32(view, 4, count, true);
      const errno = wasi.fdWrite(fd, 0, 1, 8);
      if (errno !== 0) return -errno;
      const written = dataViewGetUint32(view, 8, true);
      if (written === 0) return -EIO;
      offset += written;
    }
    return length;
  };
  const open = (path: string): HostOpenFile | number => {
    checkActive();
    const root = wasi.descriptors.rootPreopen();
    if (root?.resource.kind !== NodeKinds.DIRECTORY) return -ENOTCAPABLE;
    const absolute = path.startsWith("/") ? path : `${cwd}/${path}`;
    const relative = absolute.replace(/^\/+/, "") || ".";
    const resolved = fs.resolve(root.resource.handle, relative, true);
    if (typeof resolved === "number") return -resolved;
    if (resolved.node === undefined) return -ENOENT;
    const handle = resolved.node;
    fs.retain(handle);
    try {
      const stat = fs.stat(handle);
      if (stat.kind === NodeKinds.FILE || stat.kind === NodeKinds.DIRECTORY)
        return { handle, kind: stat.kind, size: stat.size };
    } catch (error) {
      fs.release(handle);
      throw error;
    }
    fs.release(handle);
    return -ENOTCAPABLE;
  };
  return { ...context, cwd, write, open };
}
