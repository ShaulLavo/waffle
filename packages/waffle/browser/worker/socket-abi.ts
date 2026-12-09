import {
  EACCES,
  EBADF,
  EFAULT,
  EINVAL,
  EMFILE,
  EMSGSIZE,
  ENOTSOCK,
  SUCCESS,
} from "../../core/control/errno.js";
import { SlotKind } from "../../core/slot-kind.js";
import {
  OpenDescription,
  descriptorKernelFd,
  descriptorSlotIncarnation,
  type Descriptor,
  type DescriptorTable,
} from "../../core/descriptors.js";
import {
  RIGHT_FD_FDSTAT_SET_FLAGS,
  RIGHT_FD_FILESTAT_GET,
  RIGHT_FD_READ,
  RIGHT_FD_WRITE,
  RIGHT_POLL_FD_READWRITE,
  RIGHT_SOCK_ACCEPT,
  RIGHT_SOCK_SHUTDOWN,
} from "../../core/rights.js";
import {
  DataViewConstructor,
  Uint8ArrayConstructor,
  dataViewGetUint32,
  dataViewSetUint32,
  isInstance,
  typedArrayLength,
  typedArraySet,
  typedArraySubarray,
  wasmMemoryBuffer,
} from "../../proc/intrinsics.ts";

const RangeErrorConstructor = RangeError;
import type { SignalDispatcherHandle } from "../../core/control/signal-restart.js";
import {
  NET_ADDR_BYTES,
  NET_DATAGRAM_MAX,
  NET_MSG_TRUNC,
  NET_SOCK_CLOEXEC,
  NET_TYPE_MASK,
  NET_TYPE_STREAM,
  NetOp,
  type SocketLaneConnection,
} from "../net/socket-lane-layout.js";
import {
  KernelSocketClient,
  KernelSocketStream,
  type KernelSocketStreamHost,
  type SocketDescriptorGrant,
  type SocketRecvResult,
} from "./socket-client.js";
import { NodeKinds } from "../../core/node-kinds.js";
import { FT_SOCKET_DGRAM } from "../../core/wasi/constants.js";
import { SLOT_CLOSED } from "../../core/slot-closed.js";

/** Full WASI rights mask granted to newly created kernel sockets (`socket`, `socketpair`). */
export const INITIAL_WASI_SOCKET_RIGHTS =
  RIGHT_FD_READ |
  RIGHT_FD_WRITE |
  RIGHT_FD_FILESTAT_GET |
  RIGHT_FD_FDSTAT_SET_FLAGS |
  RIGHT_POLL_FD_READWRITE |
  RIGHT_SOCK_ACCEPT |
  RIGHT_SOCK_SHUTDOWN;

export interface SocketAbiOptions {
  readonly client: KernelSocketClient;
  readonly host: KernelSocketStreamHost;
  readonly descriptors: DescriptorTable;
  memory(): WebAssembly.Memory;
  checkActive(): void;
  guardImport?(): void;
  readonly signalDispatcher?: SignalDispatcherHandle;
}

export type RuntimeNetImports = Record<string, (...args: number[]) => number>;

function checkSpan(memLen: number, ptr: number, len: number): boolean {
  const p = ptr >>> 0;
  const n = len >>> 0;
  return p <= memLen && n <= memLen - p;
}

/** Pointer arguments of one `recv`/`recvfrom` call; `recv` has no flags output. */
interface RecvCall {
  readonly bufPtr: number;
  readonly bufLen: number;
  readonly flags: number;
  readonly addrPtr: number;
  readonly addrLenPtr: number;
  readonly outLenPtr: number;
  readonly outFlagsPtr?: number;
}

/** Whether a resolved socket descriptor names a datagram socket. */
function isDatagram(entry: Descriptor): boolean {
  const resource = entry.resource;
  return resource.kind === NodeKinds.SOCKET && resource.filetype?.() === FT_SOCKET_DGRAM;
}

function copyGuestBytes(memory: Uint8Array, ptr: number, len: number): Uint8Array {
  if (len === 0) return new Uint8ArrayConstructor(0);
  return new Uint8ArrayConstructor(typedArraySubarray(memory, ptr, ptr + len));
}

function checkOutputAddr(
  view: DataView,
  memLen: number,
  addrPtr: number,
  addrLenPtr: number,
): { readonly present: boolean; readonly maxLen: number } | undefined {
  const aPtr = addrPtr >>> 0;
  const lPtr = addrLenPtr >>> 0;
  if (aPtr === 0 && lPtr === 0) return { present: false, maxLen: 0 };
  if (lPtr === 0 || !checkSpan(memLen, lPtr, 4)) return undefined;
  const inLen = dataViewGetUint32(view, lPtr, true);
  if (!checkSpan(memLen, aPtr, inLen)) return undefined;
  return { present: true, maxLen: inLen };
}

function writeOutputSpan(
  memBytes: Uint8Array,
  view: DataView,
  dataPtr: number,
  lenPtr: number,
  maxLen: number,
  source: Uint8Array,
): number {
  const dPtr = dataPtr >>> 0;
  const lPtr = lenPtr >>> 0;
  const memLen = typedArrayLength(memBytes);
  if (!checkSpan(memLen, lPtr, 4)) return EFAULT;
  const fullLen = typedArrayLength(source);
  const copyLen = Math.min(maxLen, fullLen);
  if (copyLen > 0) {
    if (!checkSpan(memLen, dPtr, copyLen)) return EFAULT;
    typedArraySet(memBytes, typedArraySubarray(source, 0, copyLen), dPtr);
  }
  dataViewSetUint32(view, lPtr, fullLen, true);
  return SUCCESS;
}

/**
 * Create the 15 `runtime_net` Wasm guest imports bound to this Worker's `KernelSocketClient`,
 * `DescriptorTable`, and `VfsRuntimeClient` host.
 */
export function createRuntimeNetImports(options: SocketAbiOptions): RuntimeNetImports {
  const { client, host, descriptors, checkActive, guardImport, signalDispatcher } = options;
  const enterImport = (): void => {
    guardImport?.();
    checkActive();
  };

  const memViews = (): {
    readonly bytes: Uint8Array;
    readonly view: DataView;
    readonly len: number;
  } => {
    const buffer = wasmMemoryBuffer(options.memory());
    const bytes = new Uint8ArrayConstructor(buffer);
    return { bytes, view: new DataViewConstructor(buffer), len: typedArrayLength(bytes) };
  };

  const resolveFd = (
    fd: number,
    requiredRight: bigint,
  ): { readonly entry: Descriptor; readonly grant: SocketDescriptorGrant } | number => {
    const entry = descriptors.get(fd >>> 0);
    if (!entry) return EBADF;
    if (entry.resource.kind !== NodeKinds.SOCKET) return ENOTSOCK;
    const handle = entry.resource.kernelHandle;
    if (handle === undefined) return ENOTSOCK;
    if ((entry.rightsBase & requiredRight) !== requiredRight) return EACCES;
    const kernelFd = descriptorKernelFd(entry);
    const slotIncarnation = descriptorSlotIncarnation(entry);
    const slot = host.descriptorControl.readSlot(handle);
    if (
      kernelFd === undefined ||
      slotIncarnation === undefined ||
      !slot ||
      slot === SLOT_CLOSED ||
      slot.slotIncarnation !== slotIncarnation
    ) {
      return EBADF;
    }
    return {
      entry,
      grant: { kernelFd, descId: slot.descId, slotIncarnation },
    };
  };

  const installSocketDescriptor = (
    kernelFd: number,
    expectedSlotIncarnation: number,
    rightsBase: bigint,
    cloexec: boolean,
    type: number,
  ): number => {
    let handle: number;
    try {
      handle = host.adoptKernelFd(kernelFd, "socket", expectedSlotIncarnation);
    } catch {
      return -EBADF;
    }
    const binding = host.descriptorControl.inspectHandle(handle);
    if (!binding?.snapshot || binding.snapshot.slotIncarnation !== expectedSlotIncarnation) {
      host.release(handle);
      return -EBADF;
    }
    const expectedGrant: SocketDescriptorGrant = {
      kernelFd: binding.kernelFd,
      descId: binding.snapshot.descId,
      slotIncarnation: binding.snapshot.slotIncarnation,
    };
    const stream = new KernelSocketStream(client, host, handle, expectedGrant, type);
    const desc = new OpenDescription(stream, () => {
      host.release(handle);
    });
    let guestFd: number;
    try {
      guestFd = descriptors.add(desc, { rightsBase, rightsInheriting: 0n, cloexec });
    } catch (error) {
      host.release(handle);
      return isInstance(error, RangeErrorConstructor) ? -EMFILE : -EBADF;
    }
    const bound = descriptors.get(guestFd);
    if (!bound || descriptorSlotIncarnation(bound) !== expectedSlotIncarnation) {
      descriptors.close(guestFd);
      return -EBADF;
    }
    return guestFd;
  };

  const releaseUnadoptedKernelSocket = (
    kernelFd: number,
    expectedSlotIncarnation: number,
  ): void => {
    try {
      const handle = host.adoptKernelFd(kernelFd, "socket", expectedSlotIncarnation);
      host.release(handle);
    } catch {
      // Slot was already closed or replaced by a sibling; never touch the replacement.
    }
  };

  const getName = (fd: number, addrPtr: number, addrLenPtr: number, peer: boolean): number => {
    enterImport();
    const initial = memViews();
    const outSpec = checkOutputAddr(initial.view, initial.len, addrPtr, addrLenPtr);
    if (!outSpec) return EFAULT;
    const resolved = resolveFd(fd, RIGHT_FD_FILESTAT_GET);
    if (typeof resolved === "number") return resolved;
    const res = peer ? client.getpeername(resolved.grant) : client.getsockname(resolved.grant);
    checkActive();
    if (res.errno !== 0) return res.errno;
    if (!outSpec.present) return SUCCESS;
    const after = memViews();
    return writeOutputSpan(after.bytes, after.view, addrPtr, addrLenPtr, outSpec.maxLen, res.bytes);
  };

  const callWithAddr = (
    fd: number,
    addrPtr: number,
    addrLen: number,
    run: (grant: SocketDescriptorGrant, addrBytes: Uint8Array) => number,
  ): number => {
    enterImport();
    const aPtr = addrPtr >>> 0;
    const aLen = addrLen >>> 0;
    const initial = memViews();
    if (!checkSpan(initial.len, aPtr, aLen)) return EFAULT;
    const resolved = resolveFd(fd, RIGHT_SOCK_ACCEPT);
    if (typeof resolved === "number") return resolved;
    const addrBytes =
      aLen > 0
        ? new Uint8ArrayConstructor(typedArraySubarray(initial.bytes, aPtr, aPtr + aLen))
        : new Uint8ArrayConstructor(0);
    const errno = run(resolved.grant, addrBytes);
    checkActive();
    return errno;
  };

  /** `send` and `sendto`: an empty address (`addrLen` 0) sends to the connected peer. */
  const sendTo = (
    fd: number,
    bufPtr: number,
    bufLen: number,
    flags: number,
    addrPtr: number,
    addrLen: number,
    outLenPtr: number,
  ): number => {
    enterImport();
    const bPtr = bufPtr >>> 0;
    const bLen = bufLen >>> 0;
    const aPtr = addrPtr >>> 0;
    const aLen = addrLen >>> 0;
    const oPtr = outLenPtr >>> 0;
    const initial = memViews();
    if (!checkSpan(initial.len, oPtr, 4)) return EFAULT;
    if (!checkSpan(initial.len, bPtr, bLen)) return EFAULT;
    if (!checkSpan(initial.len, aPtr, aLen)) return EFAULT;
    if (aLen > NET_ADDR_BYTES) return EINVAL;
    const resolved = resolveFd(fd, RIGHT_FD_WRITE);
    if (typeof resolved === "number") return resolved;
    // An oversized datagram fails before any of it is copied.
    if (bLen > NET_DATAGRAM_MAX && isDatagram(resolved.entry)) return EMSGSIZE;
    const data = copyGuestBytes(initial.bytes, bPtr, bLen);
    const to = aLen > 0 ? copyGuestBytes(initial.bytes, aPtr, aLen) : undefined;
    const res = client.send(resolved.grant, data, flags >>> 0, false, to);
    checkActive();
    if (res.errno !== 0) {
      signalDispatcher?.dispatchAfterEffect();
      return res.errno;
    }
    const after = memViews();
    if (!checkSpan(after.len, oPtr, 4)) return EFAULT;
    dataViewSetUint32(after.view, oPtr, res.count, true);
    signalDispatcher?.dispatchAfterEffect();
    return SUCCESS;
  };

  /**
   * `recv` and `recvfrom`. Every output is checked before a record is taken. `out_len` is the
   * bytes copied, or the full datagram length with input `MSG_TRUNC`; `out_flags` reports
   * `MSG_TRUNC` when the datagram did not fit.
   */
  const recvFrom = (fd: number, call: RecvCall): number => {
    enterImport();
    const bPtr = call.bufPtr >>> 0;
    const bLen = call.bufLen >>> 0;
    const oPtr = call.outLenPtr >>> 0;
    const fPtr = call.outFlagsPtr === undefined ? undefined : call.outFlagsPtr >>> 0;
    const initial = memViews();
    if (!checkSpan(initial.len, oPtr, 4)) return EFAULT;
    if (fPtr !== undefined && !checkSpan(initial.len, fPtr, 4)) return EFAULT;
    if (!checkSpan(initial.len, bPtr, bLen)) return EFAULT;
    const outSpec = checkOutputAddr(initial.view, initial.len, call.addrPtr, call.addrLenPtr);
    if (!outSpec) return EFAULT;
    const resolved = resolveFd(fd, RIGHT_FD_READ);
    if (typeof resolved === "number") return resolved;
    const flags = call.flags >>> 0;
    // One record never exceeds the datagram maximum, however large the buffer.
    const staged = bLen > NET_DATAGRAM_MAX && isDatagram(resolved.entry) ? NET_DATAGRAM_MAX : bLen;
    const scratch = new Uint8ArrayConstructor(staged);
    const op = fPtr === undefined ? NetOp.RECV : NetOp.RECVFROM;
    const res = client.recv(resolved.grant, scratch, flags, false, op);
    checkActive();
    const errno = res.errno !== 0 ? res.errno : writeReceived(call, outSpec.maxLen, res, scratch);
    signalDispatcher?.dispatchAfterEffect();
    return errno;
  };

  const writeReceived = (
    call: RecvCall,
    addrMax: number,
    res: SocketRecvResult,
    scratch: Uint8Array,
  ): number => {
    const bPtr = call.bufPtr >>> 0;
    const oPtr = call.outLenPtr >>> 0;
    const fPtr = call.outFlagsPtr === undefined ? undefined : call.outFlagsPtr >>> 0;
    const after = memViews();
    if (!checkSpan(after.len, oPtr, 4)) return EFAULT;
    if (fPtr !== undefined && !checkSpan(after.len, fPtr, 4)) return EFAULT;
    if (res.count > 0) {
      if (!checkSpan(after.len, bPtr, res.count)) return EFAULT;
      typedArraySet(after.bytes, typedArraySubarray(scratch, 0, res.count), bPtr);
    }
    const { addrPtr, addrLenPtr } = call;
    if ((addrPtr | addrLenPtr) !== 0) {
      const written = writeOutputSpan(
        after.bytes,
        after.view,
        addrPtr,
        addrLenPtr,
        addrMax,
        res.address,
      );
      if (written !== SUCCESS) return written;
    }
    const reported = ((call.flags >>> 0) & NET_MSG_TRUNC) !== 0 ? res.length : res.count;
    dataViewSetUint32(after.view, oPtr, reported, true);
    if (fPtr !== undefined) dataViewSetUint32(after.view, fPtr, res.flags, true);
    return SUCCESS;
  };

  const imports: RuntimeNetImports = {
    socket(domain: number, type: number, protocol: number, outFdPtr: number): number {
      enterImport();
      const outPtr = outFdPtr >>> 0;
      const initial = memViews();
      if (!checkSpan(initial.len, outPtr, 4)) return EFAULT;
      const res = client.socket(domain >>> 0, type >>> 0, protocol >>> 0);
      checkActive();
      if (res.errno !== 0) return res.errno;
      const guestFd = installSocketDescriptor(
        res.kernelFd,
        res.slotIncarnation,
        INITIAL_WASI_SOCKET_RIGHTS,
        res.cloexec,
        (type >>> 0) & NET_TYPE_MASK,
      );
      if (guestFd < 0) return -guestFd;
      const after = memViews();
      if (!checkSpan(after.len, outPtr, 4)) {
        descriptors.close(guestFd);
        return EFAULT;
      }
      dataViewSetUint32(after.view, outPtr, guestFd, true);
      return SUCCESS;
    },

    socketpair(domain: number, type: number, protocol: number, outFdsPtr: number): number {
      enterImport();
      const outPtr = outFdsPtr >>> 0;
      const initial = memViews();
      if (!checkSpan(initial.len, outPtr, 8)) return EFAULT;
      const cloexec = ((type >>> 0) & NET_SOCK_CLOEXEC) !== 0;
      const res = client.socketpair(domain >>> 0, type >>> 0, protocol >>> 0);
      checkActive();
      if (res.errno !== 0) return res.errno;
      const rights = INITIAL_WASI_SOCKET_RIGHTS;
      const base = (type >>> 0) & NET_TYPE_MASK;
      const fd0 = installSocketDescriptor(res.fd0, res.inc0, rights, cloexec, base);
      if (fd0 < 0) {
        releaseUnadoptedKernelSocket(res.fd1, res.inc1);
        return -fd0;
      }
      const fd1 = installSocketDescriptor(res.fd1, res.inc1, rights, cloexec, base);
      if (fd1 < 0) {
        descriptors.close(fd0);
        return -fd1;
      }
      const after = memViews();
      if (!checkSpan(after.len, outPtr, 8)) {
        descriptors.close(fd0);
        descriptors.close(fd1);
        return EFAULT;
      }
      dataViewSetUint32(after.view, outPtr, fd0, true);
      dataViewSetUint32(after.view, outPtr + 4, fd1, true);
      return SUCCESS;
    },

    bind(fd: number, addrPtr: number, addrLen: number): number {
      return callWithAddr(fd, addrPtr, addrLen, (grant, addrBytes) =>
        client.bind(grant, addrBytes),
      );
    },

    listen(fd: number, backlog: number): number {
      enterImport();
      const resolved = resolveFd(fd, RIGHT_SOCK_ACCEPT);
      if (typeof resolved === "number") return resolved;
      const errno = client.listen(resolved.grant, backlog | 0);
      checkActive();
      return errno;
    },

    connect(fd: number, addrPtr: number, addrLen: number): number {
      const errno = callWithAddr(fd, addrPtr, addrLen, (grant, addrBytes) =>
        client.connect(grant, addrBytes),
      );
      signalDispatcher?.dispatchAfterEffect();
      return errno;
    },

    accept4(
      fd: number,
      addrPtr: number,
      addrLenPtr: number,
      flags: number,
      outFdPtr: number,
    ): number {
      enterImport();
      const outPtr = outFdPtr >>> 0;
      const initial = memViews();
      if (!checkSpan(initial.len, outPtr, 4)) return EFAULT;
      const outSpec = checkOutputAddr(initial.view, initial.len, addrPtr, addrLenPtr);
      if (!outSpec) return EFAULT;
      const resolved = resolveFd(fd, RIGHT_SOCK_ACCEPT);
      if (typeof resolved === "number") return resolved;
      const res = client.accept4(resolved.grant, flags >>> 0);
      checkActive();
      if (res.errno !== 0) {
        signalDispatcher?.dispatchAfterEffect();
        return res.errno;
      }
      const acceptedRights = resolved.entry.rightsBase & INITIAL_WASI_SOCKET_RIGHTS;
      const guestFd = installSocketDescriptor(
        res.kernelFd,
        res.slotIncarnation,
        acceptedRights,
        res.cloexec,
        NET_TYPE_STREAM,
      );
      if (guestFd < 0) return -guestFd;
      const after = memViews();
      if (!checkSpan(after.len, outPtr, 4)) {
        descriptors.close(guestFd);
        return EFAULT;
      }
      if (outSpec.present) {
        const addrErr = writeOutputSpan(
          after.bytes,
          after.view,
          addrPtr,
          addrLenPtr,
          outSpec.maxLen,
          res.peerAddr,
        );
        if (addrErr !== SUCCESS) {
          descriptors.close(guestFd);
          return addrErr;
        }
      }
      dataViewSetUint32(after.view, outPtr, guestFd, true);
      signalDispatcher?.dispatchAfterEffect();
      return SUCCESS;
    },

    getsockname(fd: number, addrPtr: number, addrLenPtr: number): number {
      return getName(fd, addrPtr, addrLenPtr, false);
    },

    getpeername(fd: number, addrPtr: number, addrLenPtr: number): number {
      return getName(fd, addrPtr, addrLenPtr, true);
    },

    getsockopt(fd: number, level: number, optname: number, valPtr: number, lenPtr: number): number {
      enterImport();
      const lPtr = lenPtr >>> 0;
      const vPtr = valPtr >>> 0;
      const initial = memViews();
      if (!checkSpan(initial.len, lPtr, 4)) return EFAULT;
      const inLen = dataViewGetUint32(initial.view, lPtr, true);
      if (!checkSpan(initial.len, vPtr, inLen)) return EFAULT;
      const resolved = resolveFd(fd, RIGHT_FD_FILESTAT_GET);
      if (typeof resolved === "number") return resolved;
      const res = client.getsockopt(resolved.grant, level | 0, optname | 0);
      checkActive();
      if (res.errno !== 0) return res.errno;
      const after = memViews();
      return writeOutputSpan(after.bytes, after.view, vPtr, lPtr, inLen, res.bytes);
    },

    setsockopt(fd: number, level: number, optname: number, valPtr: number, valLen: number): number {
      enterImport();
      const vPtr = valPtr >>> 0;
      const vLen = valLen >>> 0;
      const initial = memViews();
      if (!checkSpan(initial.len, vPtr, vLen)) return EFAULT;
      const resolved = resolveFd(fd, RIGHT_FD_FDSTAT_SET_FLAGS);
      if (typeof resolved === "number") return resolved;
      const valBytes =
        vLen > 0
          ? new Uint8ArrayConstructor(typedArraySubarray(initial.bytes, vPtr, vPtr + vLen))
          : new Uint8ArrayConstructor(0);
      const errno = client.setsockopt(resolved.grant, level | 0, optname | 0, valBytes);
      checkActive();
      return errno;
    },

    send(fd: number, bufPtr: number, bufLen: number, flags: number, outLenPtr: number): number {
      return sendTo(fd, bufPtr, bufLen, flags, 0, 0, outLenPtr);
    },

    sendto(
      fd: number,
      bufPtr: number,
      bufLen: number,
      flags: number,
      addrPtr: number,
      addrLen: number,
      outLenPtr: number,
    ): number {
      return sendTo(fd, bufPtr, bufLen, flags, addrPtr, addrLen, outLenPtr);
    },

    recv(fd: number, bufPtr: number, bufLen: number, flags: number, outLenPtr: number): number {
      return recvFrom(fd, { bufPtr, bufLen, flags, addrPtr: 0, addrLenPtr: 0, outLenPtr });
    },

    recvfrom(
      fd: number,
      bufPtr: number,
      bufLen: number,
      flags: number,
      addrPtr: number,
      addrLenPtr: number,
      outLenPtr: number,
      outFlagsPtr: number,
    ): number {
      const call = { bufPtr, bufLen, flags, addrPtr, addrLenPtr, outLenPtr, outFlagsPtr };
      return recvFrom(fd, call);
    },

    shutdown(fd: number, how: number): number {
      enterImport();
      const resolved = resolveFd(fd, RIGHT_SOCK_SHUTDOWN);
      if (typeof resolved === "number") return resolved;
      const errno = client.shutdown(resolved.grant, how >>> 0);
      checkActive();
      return errno;
    },
  };

  return imports;
}

export interface WorkerKernelSocketsBootstrap {
  readonly connection: SocketLaneConnection;
  readonly park?: Int32Array;
  readonly host: KernelSocketStreamHost;
  readonly descriptors: DescriptorTable;
  readonly netImports: RuntimeNetImports;
  memory(): WebAssembly.Memory;
  checkActive(): void;
  checkFatal?(): void;
  isJobStopped?(): boolean;
  parkIfJobStopped?(): void;
  guardImport?(): void;
  interruptPending(): boolean;
  raiseSigpipe(): void;
  readonly signalDispatcher?: SignalDispatcherHandle;
}

/** Convenience factory used by `browser/worker.ts` when `req.socketLane` is present. */
export function attachKernelSockets(options: SocketAbiOptions): {
  readonly imports: RuntimeNetImports;
  createStream(handle: number): KernelSocketStream;
  importSocket(_kernelFd: number, handle: number): KernelSocketStream;
  dispose(): void;
} {
  const createStream = (handle: number) =>
    new KernelSocketStream(options.client, options.host, handle);
  // A socket another lane of this process created is served through this lane's socket client.
  options.descriptors.setSlotMaterializer(SlotKind.SOCKET, (slot) =>
    createStream(slot.binding.handle),
  );
  return {
    imports: createRuntimeNetImports(options),
    createStream,
    importSocket: (_kernelFd: number, handle: number) => createStream(handle),
    dispose: () => options.client.dispose(),
  };
}

/** Populate `netImports` and return the socket stream factory + disposer for a guest Worker. */
export function bootstrapWorkerKernelSockets(
  options: WorkerKernelSocketsBootstrap,
): ReturnType<typeof attachKernelSockets> {
  const client = new KernelSocketClient({
    connection: options.connection,
    ...(options.park ? { park: options.park } : {}),
    checkActive: options.checkActive,
    ...(options.checkFatal ? { checkFatal: options.checkFatal } : {}),
    ...(options.isJobStopped ? { isJobStopped: options.isJobStopped } : {}),
    ...(options.parkIfJobStopped ? { parkIfJobStopped: options.parkIfJobStopped } : {}),
    interruptPending: options.interruptPending,
    raiseSigpipe: options.raiseSigpipe,
    ...(options.signalDispatcher ? { signalDispatcher: options.signalDispatcher } : {}),
  });
  const attached = attachKernelSockets({
    client,
    host: options.host,
    descriptors: options.descriptors,
    memory: options.memory,
    checkActive: options.checkActive,
    ...(options.guardImport ? { guardImport: options.guardImport } : {}),
    ...(options.signalDispatcher ? { signalDispatcher: options.signalDispatcher } : {}),
  });
  Object.assign(options.netImports, attached.imports);
  return attached;
}
