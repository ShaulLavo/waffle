import { allocateSharedControl } from "../../memory/control.js";
import {
  GrantRevocation,
  GraphicsMessage,
  OpenControl,
  OpenStatus,
  type GraphicsConnection,
  type GraphicsOpen,
} from "../display/protocol.js";
import { createDisplayImports, guestOutput, guestSpan } from "../display/guest.js";
import {
  atomicsLoad,
  atomicsCompareExchange,
  atomicsStore,
  atomicsNotify,
  atomicsWait,
  dataViewSetUint32,
  dataViewGetUint32,
  DataViewConstructor,
  Int32ArrayConstructor,
  MapConstructor,
  mapGet,
  mapSet,
  mapSize,
  mapForEach,
  mapDelete,
  reflectApply,
  typedArrayBuffer,
  typedArrayByteOffset,
  typedArrayLength,
  Uint8ArrayConstructor,
  objectCreate,
} from "../../proc/intrinsics.js";
import { gpuPayloadLayout } from "../display/generated/graphics-layout.js";
import { PayloadDirectory, terminalErrno } from "./payload.js";
import { RecordRing, RingResultKind, type RingReadResult } from "./ring.js";
import { LogicalAppend } from "./transport.js";
import { ProcessError } from "../../core/control/errors.js";
import { GPU_ERRNO, GPU_TERMINAL, GpuResourceError } from "./protocol.js";

interface GuestGpuConnection {
  readonly control: Int32Array;
  readonly commands: RecordRing;
  readonly replies: RecordRing;
  readonly payload: PayloadDirectory;
  closed: boolean;
}
const minimum = Math.min;
const now = performance.now.bind(performance);
/** Capture the actual port hooks at bootstrap, before any executor/guest runs. */
export function createGraphicsGuest(
  connection: GraphicsConnection,
  memory: () => WebAssembly.Memory,
  live: () => void,
) {
  const port = connection.port;
  const revocation = new Int32ArrayConstructor(connection.revocation);
  const sendMethod = port.postMessage,
    closeMethod = port.close;
  const send = (message: unknown) => reflectApply(sendMethod, port, [message]);
  const connections = new MapConstructor<number, GuestGpuConnection>();
  let next = 1;
  const terminal = (entry: GuestGpuConnection) => entry.commands.terminal()?.reason;
  const errno = (reason: number | undefined) =>
    reason === GPU_TERMINAL.resource ? GPU_ERRNO.resource : GPU_ERRNO.terminal;
  const synchronize = (entry: GuestGpuConnection): void => {
    if (!atomicsLoad(revocation, GrantRevocation.flag)) return;
    const reason = entry.commands.terminate(GPU_TERMINAL.revoked).reason;
    entry.replies.terminate(reason);
    entry.payload.mirror(reason);
    publishTerminal(entry, reason);
  };
  const get = (id: number): GuestGpuConnection => {
    const entry = mapGet(connections, id);
    if (!entry) throw new ProcessError(id > 0 && id < next ? 64 : 8, "Unknown GPU connection");
    synchronize(entry);
    return entry;
  };
  const close = (id: number, terminalReason: number = GPU_TERMINAL.closed): number => {
    const entry = mapGet(connections, id);
    if (!entry) return id > 0 && id < next ? 0 : -8;
    entry.closed = true;
    const reason = entry.commands.terminate(terminalReason).reason;
    entry.replies.terminate(reason);
    entry.payload.mirror(reason);
    publishTerminal(entry, reason);
    mapDelete(connections, id);
    send({ __proto__: null, type: GraphicsMessage.CLOSE, id });
    return 0;
  };
  const open = (flags: number, ptr: number): number => {
    const output = guestOutput(memory, ptr, 4);
    if (flags !== 0) return -28;
    if (atomicsLoad(revocation, GrantRevocation.flag)) return GPU_ERRNO.terminal;
    if (mapSize(connections) >= 8 || next > 0xffffffff) return -33;
    // Admission happens before each fixed backing is constructed. Failed partial opens
    // deliberately consume the incarnation's monotonic control grant.
    const control = allocateSharedControl(64);
    const commands = allocateSharedControl(connection.commandBytes + 64);
    const replies = allocateSharedControl(connection.completionBytes + 64);
    const arena = allocateSharedControl(gpuPayloadLayout.byteLength);
    const entry: GuestGpuConnection = {
      control: new Int32ArrayConstructor(control),
      commands: new RecordRing(commands, 8),
      replies: new RecordRing(replies, 16),
      payload: new PayloadDirectory(arena),
      closed: false,
    };
    const id = next++;
    mapSet(connections, id, entry);
    const message: GraphicsOpen = {
      type: GraphicsMessage.OPEN,
      id,
      control,
      commands,
      replies,
      arena,
    };
    try {
      send(message);
    } catch {
      entry.closed = true;
      const reason = entry.commands.terminate(GPU_TERMINAL.service).reason;
      entry.replies.terminate(reason);
      entry.payload.mirror(reason);
      publishTerminal(entry, reason);
      mapDelete(connections, id);
      return atomicsLoad(entry.control, OpenControl.status);
    }
    while (atomicsLoad(entry.control, OpenControl.status) === OpenStatus.pending) {
      live();
      synchronize(entry);
      atomicsWait(entry.control, OpenControl.status, OpenStatus.pending, 10);
    }
    live();
    const status = atomicsLoad(entry.control, OpenControl.status);
    if (status < 0) {
      mapDelete(connections, id);
      return status;
    }
    dataViewSetUint32(output, 0, id, true);
    return 0;
  };
  const append = (id: number, ptr: number, length: number): number => {
    const bytes = guestSpan(memory, ptr, length);
    const entry = get(id);
    if (entry.closed || terminal(entry)) return errno(terminal(entry));
    const append = new LogicalAppend(entry.commands, bytes);
    for (;;) {
      live();
      synchronize(entry);
      const seen = entry.commands.sequence();
      const result = append.advance();
      if (result === "done") return 0;
      if (result === "terminal") return errno(terminal(entry));
      if (result !== "progress") entry.commands.wait(seen, 10, live);
    }
  };
  const completions = (
    id: number,
    ptr: number,
    length: number,
    ns: bigint,
    written: number,
  ): number => {
    const destination = guestSpan(memory, ptr, length);
    const output = guestOutput(memory, written, 4);
    const entry = get(id);
    const deadline = ns < 0n ? Infinity : now() + Number(ns) / 1e6;
    for (;;) {
      live();
      synchronize(entry);
      const seen = entry.replies.sequence();
      const result = drainReplies(entry, destination);
      if (result !== 0) {
        if (result > 0) dataViewSetUint32(output, 0, result, true);
        return result > 0 ? 0 : result;
      }
      const remaining = deadline - now();
      if (remaining <= 0) {
        dataViewSetUint32(output, 0, 0, true);
        return 0;
      }
      entry.replies.wait(seen, minimum(10, remaining), live);
    }
  };
  const invoke = (operation: () => number): number => {
    live();
    try {
      return operation();
    } catch (error) {
      live();
      if (error instanceof GpuResourceError) return GPU_ERRNO.resource;
      return error instanceof ProcessError ? -error.errno : -28;
    }
  };
  const imports: WebAssembly.Imports = objectCreate(null);
  imports.runtime_window = createDisplayImports(connection, memory, live);
  if (connection.gpu)
    imports.runtime_gpu = {
      open: (flags: number, ptr: number) => invoke(() => open(flags, ptr)),
      append: (id: number, ptr: number, length: number) => invoke(() => append(id, ptr, length)),
      completions: (id: number, ptr: number, length: number, ns: bigint, written: number) =>
        invoke(() => completions(id, ptr, length, ns, written)),
      payload: (id: number, handle: number, ptr: number, length: number) =>
        invoke(() => {
          const destination = guestSpan(memory, ptr, length);
          const bytes = guestSpan(memory, handle, 8);
          const view = new DataViewConstructor(
            typedArrayBuffer(bytes),
            typedArrayByteOffset(bytes),
            8,
          );
          const identity = {
            id: dataViewGetUint32(view, 0, true),
            generation: dataViewGetUint32(view, 4, true),
          };
          const entry = get(id);
          if (entry.closed || terminal(entry)) return errno(terminal(entry));
          return entry.payload.copyOnce(
            identity,
            destination,
            () => terminal(entry),
            (candidate) => {
              const reason = entry.commands.terminate(candidate).reason;
              entry.replies.terminate(reason);
              entry.payload.mirror(reason);
              atomicsStore(entry.control, OpenControl.reason, reason);
              atomicsStore(entry.control, OpenControl.status, terminalErrno(reason));
              atomicsNotify(entry.control, OpenControl.status);
              return reason;
            },
          );
        }),
      close: (id: number) => invoke(() => close(id)),
    };
  const retireConnection = (entry: GuestGpuConnection, id: number, reason: number): void => {
    if (entry.closed) return;
    try {
      close(id, reason);
    } catch {
      /* Continue retiring the remaining connections. */
    }
  };
  return {
    imports,
    dispose(signaled = false) {
      const reason = signaled ? GPU_TERMINAL.revoked : GPU_TERMINAL.closed;
      try {
        mapForEach(connections, (entry, id) => retireConnection(entry, id, reason));
      } finally {
        reflectApply(closeMethod, port, []);
      }
    },
  };
}
/**
 * Bytes drained, 0 while the connection is live and has nothing committed, or a negative errno.
 * Only the reply ring decides the terminal errno: the service terminates the command ring before
 * it publishes the closed reply, and `readInto` reports terminal only after every committed
 * reply, including that closed record, has drained.
 */
function drainReplies(entry: GuestGpuConnection, destination: Uint8Array): number {
  let written = 0;
  while (written < typedArrayLength(destination)) {
    const output = new Uint8ArrayConstructor(
      typedArrayBuffer(destination),
      typedArrayByteOffset(destination) + written,
      typedArrayLength(destination) - written,
    );
    const result = entry.replies.readInto(output);
    if (result.kind !== RingResultKind.record) return written || emptyDrain(result);
    written += result.bytes;
  }
  return written || -42;
}
function emptyDrain(
  result: Exclude<RingReadResult, { kind: typeof RingResultKind.record }>,
): number {
  if (result.kind === RingResultKind.short) return -42;
  return result.kind === RingResultKind.terminal ? terminalErrno(result.reason) : 0;
}

function publishTerminal(entry: GuestGpuConnection, reason: number): void {
  atomicsStore(entry.control, OpenControl.reason, reason);
  const previous = atomicsLoad(entry.control, OpenControl.status);
  if (previous >= 0)
    atomicsCompareExchange(entry.control, OpenControl.status, previous, terminalErrno(reason));
  atomicsNotify(entry.control, OpenControl.status);
}
