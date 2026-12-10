import { Wasi } from "../../core/wasi.js";
import { ExecutionUnwind } from "../../core/unwind.js";
import { RIGHTS_ALL } from "../../core/rights.js";
import { releaseOriginOfd } from "../../core/open-file.js";
import {
  createFilesystemDescriptorCodec,
  type FilesystemKernelFdToken,
} from "../../proc/filesystem-codec.js";
import { VfsRuntimeClient, type VfsConnection } from "../../vfs/runtime-bridge.js";
import { guestFunction, guestModule } from "./publication-wasm.js";

type Command =
  | { readonly id: number; readonly op: "open"; readonly path: string; readonly rights?: string }
  | { readonly id: number; readonly op: "dup"; readonly fd: number }
  | { readonly id: number; readonly op: "renumber"; readonly from: number; readonly to: number }
  | { readonly id: number; readonly op: "close"; readonly fd: number }
  | { readonly id: number; readonly op: "flock"; readonly fd: number; readonly operation: number }
  | {
      readonly id: number;
      readonly op: "rawFlock";
      readonly fd: number;
      readonly ofdId: string;
      readonly operation: number;
    }
  | { readonly id: number; readonly op: "setFatal"; readonly fatal: boolean }
  | { readonly id: number; readonly op: "threadExit" }
  | {
      readonly id: number;
      readonly op: "lock";
      readonly fd: number;
      readonly cmd: number;
      readonly type: number;
      readonly whence: number;
      readonly start: string;
      readonly len: string;
    }
  | { readonly id: number; readonly op: "export"; readonly fd: number }
  | { readonly id: number; readonly op: "import"; readonly token: FilesystemKernelFdToken }
  | { readonly id: number; readonly op: "dispose" };

type LockCall = (
  fd: number,
  cmd: number,
  type: number,
  whence: number,
  start: bigint,
  len: bigint,
  out: number,
) => number;

interface GuestState {
  readonly client: VfsRuntimeClient;
  readonly wasi: Wasi;
  readonly memory: WebAssembly.Memory;
  readonly fdFlock: (fd: number, op: number) => number;
  readonly fdLock: LockCall;
  readonly fdClose: (fd: number) => number;
  readonly fdRenumber: (from: number, to: number) => number;
}

let state: GuestState | undefined;
let fatalActive = false;

class WorkerFatalSignal extends ExecutionUnwind {
  constructor() {
    super("fatal-signal");
  }
}

function guest(): GuestState {
  if (!state) throw new Error("lock worker is not initialized");
  return state;
}

function openPath(path: string, rights: bigint): number {
  const { client, wasi } = guest();
  const root = client.preopen("/");
  const resolved = client.resolve(root, path, true, true);
  if (typeof resolved === "number" || resolved.node === undefined)
    throw new Error(`resolve failed: ${String(resolved)}`);
  const handle = resolved.node;
  client.retain(handle);
  const resource = { kind: "file" as const, handle, append: false, fdflags: 0 };
  return wasi.descriptors.open(resource, rights, 0n, () => releaseOriginOfd(client, resource));
}

function runLockCommand(cmd: Extract<Command, { op: "lock" }>): unknown {
  const { fdLock, memory } = guest();
  const outPtr = 64;
  const errno = fdLock(
    cmd.fd,
    cmd.cmd,
    cmd.type,
    cmd.whence,
    BigInt(cmd.start),
    BigInt(cmd.len),
    outPtr,
  );
  if (cmd.cmd !== 0 && cmd.cmd !== 3) return { errno };
  const view = new DataView(memory.buffer);
  return {
    errno,
    conflict: {
      type: view.getUint32(outPtr, true),
      pid: view.getInt32(outPtr + 4, true),
      start: view.getBigInt64(outPtr + 8, true).toString(),
      len: view.getBigInt64(outPtr + 16, true).toString(),
    },
  };
}

function runFlock(fd: number, operation: number): unknown {
  try {
    return guest().fdFlock(fd, operation);
  } catch (error) {
    if (error instanceof WorkerFatalSignal) return "FATAL_UNWIND";
    throw error;
  }
}

function rawFlock(cmd: Extract<Command, { op: "rawFlock" }>): number {
  const { client, wasi } = guest();
  const entry = wasi.descriptors.get(cmd.fd);
  if (!entry || (entry.resource.kind !== "file" && entry.resource.kind !== "directory"))
    throw new Error("bad fd");
  return client.locks.flock(entry.resource.handle, cmd.ofdId, cmd.operation);
}

/** These guests run for no owner process; the filesystem codec ignores the process id. */
const NO_PROCESS = 0;

/** Describe `fd` by this process's own kernel fd; the page clones it into the child's table. */
function exportDescriptor(fd: number): FilesystemKernelFdToken {
  const { client, wasi } = guest();
  const entry = wasi.descriptors.get(fd);
  if (!entry) throw new Error(`bad fd ${fd}`);
  return createFilesystemDescriptorCodec(client).export(
    entry,
    NO_PROCESS,
  ) as FilesystemKernelFdToken;
}

function importDescriptor(token: FilesystemKernelFdToken): number {
  const { client, wasi } = guest();
  const description = createFilesystemDescriptorCodec(client).import(token, NO_PROCESS);
  return wasi.descriptors.add(description, { rightsBase: RIGHTS_ALL, rightsInheriting: 0n });
}

function dispose(): true {
  const { client, wasi } = guest();
  wasi.releasePosixLocks();
  wasi.descriptors.dispose();
  client.dispose();
  return true;
}

function handleCommand(cmd: Command): unknown {
  const current = guest();
  switch (cmd.op) {
    case "open":
      return openPath(cmd.path, cmd.rights ? BigInt(cmd.rights) : RIGHTS_ALL);
    case "dup":
      return current.wasi.descriptors.dup(cmd.fd);
    case "renumber":
      return current.fdRenumber(cmd.from, cmd.to);
    case "close":
      return current.fdClose(cmd.fd);
    case "flock":
      return runFlock(cmd.fd, cmd.operation);
    case "rawFlock":
      return rawFlock(cmd);
    case "setFatal":
      fatalActive = cmd.fatal;
      return true;
    case "threadExit":
      // A thread leaves its process: its lane goes away, the shared descriptor table stays.
      current.wasi.suppressPosixClose();
      current.client.dispose();
      return true;
    case "lock":
      return runLockCommand(cmd);
    case "export":
      return exportDescriptor(cmd.fd);
    case "import":
      return importDescriptor(cmd.token);
    case "dispose":
      return dispose();
  }
}

function initialize(
  connection: VfsConnection,
  interrupt: SharedArrayBuffer,
  park?: SharedArrayBuffer,
): void {
  const parkView = park ? new Int32Array(park, 0, 1) : undefined;
  const client = new VfsRuntimeClient(connection, parkView);
  const interruptCell = new Int32Array(interrupt);
  const memory = new WebAssembly.Memory({ initial: 4 });
  const wasi = new Wasi({
    args: ["lock-worker"],
    env: {},
    fs: client,
    preopens: { "/": "/" },
    namespaces: { env: { memory } },
    stdout() {},
    stderr() {},
    sleep() {},
    checkActive: () => {
      if (fatalActive) throw new WorkerFatalSignal();
    },
    interruptPending: () => Atomics.load(interruptCell, 0) !== 0,
  });
  const lockMod = guestModule("runtime_fs", [
    { name: "fd_flock", parameters: ["i32", "i32"] },
    { name: "fd_lock", parameters: ["i32", "i32", "i32", "i32", "i64", "i64", "i32"] },
  ]);
  const lockInst = new WebAssembly.Instance(lockMod, wasi.imports(lockMod));
  wasi.start(lockInst);
  const closeMod = guestModule("wasi_snapshot_preview1", [
    { name: "fd_close", parameters: ["i32"] },
    { name: "fd_renumber", parameters: ["i32", "i32"] },
  ]);
  const closeInst = new WebAssembly.Instance(closeMod, wasi.imports(closeMod));
  state = {
    client,
    wasi,
    memory,
    fdFlock: guestFunction(lockInst, "fd_flock"),
    fdLock: guestFunction(lockInst, "fd_lock"),
    fdClose: guestFunction(closeInst, "fd_close"),
    fdRenumber: guestFunction(closeInst, "fd_renumber"),
  };
}

self.onmessage = ({ data }: MessageEvent) => {
  if (data.init) {
    initialize(
      data.connection as VfsConnection,
      data.interrupt as SharedArrayBuffer,
      data.park as SharedArrayBuffer | undefined,
    );
    self.postMessage({ ready: true });
    return;
  }
  const cmd = data as Command;
  try {
    const value = handleCommand(cmd);
    self.postMessage({ id: cmd.id, value });
  } catch (error) {
    self.postMessage({ id: cmd.id, error: String(error) });
  }
};
