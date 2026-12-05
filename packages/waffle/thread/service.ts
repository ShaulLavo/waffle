import { DescriptorTable, type Descriptor, type Resource } from "../core/descriptors.ts";
import { FilesystemError } from "../core/filesystem.ts";
import {
  claimFileOffset,
  shareFileResource,
  type AsyncFileOffsetLease,
} from "../core/open-file.ts";
import {
  RIGHT_FD_READ,
  RIGHT_FD_WRITE,
  RIGHT_FD_SEEK,
  RIGHT_FD_TELL,
  RIGHT_FD_FILESTAT_GET,
} from "../core/rights.ts";
import {
  VfsRuntimeClient as FilesystemClient,
  VFS_PAGE_BYTES as PAGE,
  revokeVfsIdentity as revokeFilesystem,
  isVfsIdentityRevoked as isRevoked,
  wakeVfsLaneLost,
  type VfsConnection,
} from "../vfs/runtime-bridge.ts";
import { VfsGuestClient } from "../vfs/transport/guest-client.ts";
import { atomicsLoad, atomicsWaitAsyncFor } from "../proc/intrinsics.ts";
import type {
  CallKey,
  GuestSpan,
  ThreadDescriptorStat,
  ThreadOperation,
  ThreadResult,
} from "./protocol.ts";

const filetypes: Readonly<Record<Resource["kind"], number>> = {
  file: 4,
  directory: 3,
  pipe: 0,
  terminal: 2,
  device: 2,
  socket: 6,
};
const FDFLAG_APPEND = 1;
function descriptorFlags(resource: Resource): number {
  if (resource.kind === "directory") return 0;
  const flags = resource.fdflags ?? 0;
  if (resource.kind !== "file") return flags;
  return (flags & ~FDFLAG_APPEND) | (resource.append ? FDFLAG_APPEND : 0);
}

function descriptorStat(entry: Descriptor): ThreadDescriptorStat {
  const resource = entry.resource;
  return {
    filetype: filetypes[resource.kind],
    flags: descriptorFlags(resource),
    rightsBase: entry.rightsBase,
    rightsInheriting: entry.rightsInheriting,
  };
}

interface ServiceSafetyReceipt {
  readonly directory: string;
  readonly pid: number;
}

type FileResource = Extract<Resource, { kind: "file" }>;
interface Operation {
  readonly tid: number;
  readonly pin: Descriptor;
  readonly request: ThreadOperation;
  readonly fdflags: number;
  retained: boolean;
}

function operationRight(kind: ThreadOperation["kind"]): bigint {
  if (kind === "read") return RIGHT_FD_READ;
  if (kind === "write") return RIGHT_FD_WRITE;
  if (kind === "tell") return RIGHT_FD_TELL;
  if (kind === "seek") return RIGHT_FD_SEEK;
  return RIGHT_FD_FILESTAT_GET;
}

/** Internal embedding only. Its owner must drain before the filesystem reap fence. */
export class ThreadService {
  private readonly active = new Set<Promise<ThreadResult>>();
  private readonly operations = new Set<Operation>();
  private readonly busyLanes = new Set<number>();
  private readonly failures: unknown[] = [];
  private readonly lanes = new Map<number, number>();
  private readonly threadClients = new Map<
    number,
    { readonly client: VfsGuestClient; readonly sab: SharedArrayBuffer }
  >();
  private readonly tails = new WeakMap<Resource, Promise<unknown>>();
  /** Kernel requests still on a lane; cancellation retires only after each settles. */
  private readonly remote = new Set<Promise<unknown>>();
  private readonly cancelled = Promise.withResolvers<void>();
  private phase: "open" | "draining" = "open";
  private retirement: Promise<void> | undefined;
  private safety: Promise<ServiceSafetyReceipt> | undefined;
  private receipt: ServiceSafetyReceipt | undefined;
  private disposal: { error?: unknown } | undefined;

  constructor(
    private readonly options: Readonly<{
      directory: string;
      pid: number;
      memory: WebAssembly.Memory;
      filesystem: FilesystemClient;
      descriptors: DescriptorTable;
    }>,
  ) {}

  submit(call: CallKey, request: ThreadOperation): Promise<ThreadResult> {
    if (isRevoked(this.options.filesystem.connection)) this.cancelAll();
    if (this.phase !== "open") return Promise.resolve({ kind: "error", errno: 11 });
    this.admit(call);
    const tid = call.thread.tid;
    if (request.kind === "umask") return this.umask(tid, request.mask);
    const pin = this.options.descriptors.get(request.fd);
    if (!pin) return Promise.resolve({ kind: "error", errno: 8 });
    if (request.kind === "fdstat")
      return Promise.resolve({ kind: "ok", value: descriptorStat(pin) });
    if (request.kind === "close") {
      try {
        this.options.descriptors.close(request.fd);
      } catch (error) {
        this.failures.push(error);
        throw error;
      }
      return Promise.resolve({ kind: "ok", value: 0 });
    }
    let copied: ThreadOperation;
    try {
      copied = this.copyRequest(request);
    } catch (error) {
      return Promise.resolve(this.ioError(error));
    }
    pin.description.retain();
    const operation: Operation = {
      tid,
      pin: { ...pin },
      request: copied,
      fdflags: "fdflags" in pin.resource ? (pin.resource.fdflags ?? 0) : 0,
      retained: false,
    };
    this.operations.add(operation);
    this.busyLanes.add(tid);
    const result = this.run(operation).finally(() => {
      this.busyLanes.delete(tid);
      if (!operation.retained) {
        this.operations.delete(operation);
        pin.description.drop();
      }
    });
    this.active.add(result);
    void result.then(
      () => this.active.delete(result),
      (error: unknown) => {
        this.failures.push(error);
        this.active.delete(result);
      },
    );
    return result;
  }

  attachThreadLane(tid: number, connection: VfsConnection): void {
    this.retireThreadLane(tid);
    const client = new VfsGuestClient({
      laneId: connection.laneId,
      sab: connection.sab,
      doorbellPort: connection.port,
      ownerEpoch: connection.ownerEpoch,
      caller: connection.caller,
    });
    this.threadClients.set(tid, { client, sab: connection.sab });
  }

  retireThreadLane(tid: number): void {
    const existing = this.threadClients.get(tid);
    if (!existing) return;
    this.threadClients.delete(tid);
    wakeVfsLaneLost({ sab: existing.sab });
    existing.client.close();
  }

  cancelAll(): void {
    if (this.phase !== "open") return;
    this.phase = "draining";
    revokeFilesystem(this.options.filesystem.connection);
    for (const { sab } of this.threadClients.values()) wakeVfsLaneLost({ sab });
    this.cancelled.resolve();
    this.retirement = this.retireRemote();
  }

  private async retireRemote(): Promise<void> {
    while (this.remote.size) await Promise.allSettled(Array.from(this.remote));
  }

  async drain(): Promise<void> {
    if (this.phase === "open") throw new Error("thread service admission is not sealed");
    await Promise.allSettled(Array.from(this.active));
    await this.retirement;
    if (this.failures.length)
      throw new AggregateError(this.failures, "thread service drain failed");
  }

  quiesce(): Promise<ServiceSafetyReceipt> {
    return (this.safety ??= this.fence());
  }

  disposeCanonical(
    receipt: ServiceSafetyReceipt,
    canonical: { descriptors: DescriptorTable; dropWatches(): void },
  ): void {
    if (receipt !== this.receipt || canonical.descriptors !== this.options.descriptors)
      throw new Error("foreign or premature thread service safety receipt");
    if (this.disposal) {
      if ("error" in this.disposal) throw this.disposal.error;
      return;
    }
    this.disposal = {};
    const errors: unknown[] = [];
    try {
      canonical.dropWatches();
    } catch (error) {
      errors.push(error);
    }
    try {
      canonical.descriptors.dispose();
    } catch (error) {
      errors.push(error);
    }
    for (const tid of Array.from(this.threadClients.keys())) {
      this.retireThreadLane(tid);
    }
    if (!errors.length) return;
    const error = new AggregateError(errors, "thread canonical disposal failed");
    this.disposal.error = error;
    throw error;
  }

  private async fence(): Promise<ServiceSafetyReceipt> {
    this.cancelAll();
    await this.drain();
    return (this.receipt = Object.freeze({
      directory: this.options.directory,
      pid: this.options.pid,
    }));
  }

  private admit({ thread, sequence }: CallKey): void {
    if (this.busyLanes.has(thread.tid)) throw new Error("thread lane already has a pending call");
    if (thread.directory !== this.options.directory || thread.pid !== this.options.pid)
      throw new Error("foreign thread service call");
    if (
      !Number.isSafeInteger(thread.tid) ||
      thread.tid < 0 ||
      !Number.isSafeInteger(sequence) ||
      sequence <= (this.lanes.get(thread.tid) ?? 0)
    )
      throw new Error("stale thread service call");
    this.lanes.set(thread.tid, sequence);
  }

  private copyRequest(request: ThreadOperation): ThreadOperation {
    if (request.kind !== "read" && request.kind !== "write") return { ...request };
    const spans = request.spans.map(({ address, length }) => {
      this.span({ address, length });
      return { address, length };
    });
    if (request.position !== undefined) this.position(request.position);
    return { ...request, spans };
  }

  private async run(operation: Operation): Promise<ThreadResult> {
    try {
      this.live();
      this.rights(operation);
      if (operation.request.kind === "stat") return await this.stat(operation);
      if (operation.pin.resource.kind !== "file") return await this.stream(operation);
      const resource = operation.pin.resource;
      if (
        operation.request.kind === "write" &&
        operation.request.spans.every((span) => span.length === 0)
      )
        return { kind: "ok", value: 0 };
      shareFileResource(resource, this.options.filesystem.connection);
      if ("position" in operation.request && operation.request.position !== undefined)
        return await this.file(operation, resource, operation.request.position);
      const previous = this.tails.get(resource);
      const result = this.sequential(operation, resource, previous);
      this.tails.set(resource, result);
      return await result;
    } catch (error) {
      // A failed remote retirement retains pins and offsets for the aggregate cleanup owner.
      if (this.phase !== "open") await this.retire(operation);
      return this.ioError(error);
    }
  }

  private async sequential(
    operation: Operation,
    resource: FileResource,
    previous?: Promise<unknown>,
  ) {
    await Promise.race([previous?.catch(() => {}), this.cancelled.promise]);
    this.live();
    const lease = await this.offset(resource);
    const leaseState: { current: "held" | "settled" | "deferred" } = { current: "held" };
    try {
      return await this.file(operation, resource, lease.position, lease, (next) => {
        leaseState.current = next;
      });
    } finally {
      // Revocation can reject value() while remote preparation still owns this operation.
      if (this.phase !== "open") await this.retireSequential(operation, lease, leaseState.current);
      if (leaseState.current !== "deferred") lease.release();
    }
  }

  private async retireSequential(
    operation: Operation,
    lease: AsyncFileOffsetLease,
    leaseState: "held" | "settled" | "deferred",
  ): Promise<void> {
    try {
      await this.retire(operation);
    } catch (error) {
      if (leaseState === "settled") lease.release();
      throw error;
    }
  }

  private async offset(resource: FileResource): Promise<AsyncFileOffsetLease> {
    for (;;) {
      this.live();
      const claim = claimFileOffset(resource);
      if (claim.kind === "acquired") return claim.lease;
      if (claim.kind === "failed") throw new FilesystemError(claim.errno);
      await this.wait(claim.word, claim.observed);
    }
  }

  private async file(
    operation: Operation,
    resource: FileResource,
    position: number,
    lease?: AsyncFileOffsetLease,
    onLeaseState?: (state: "settled" | "deferred") => void,
  ): Promise<ThreadResult> {
    this.live();
    const request = operation.request;
    if (request.kind === "tell") return { kind: "ok", value: position };
    if (request.kind === "seek") {
      let base = 0;
      if (request.whence === "end")
        base = (await this.request(operation, "stat", [resource.handle])).size;
      else if (request.whence === "current") base = position;
      const next = base + request.offset;
      this.position(next);
      this.live();
      lease!.commit(next);
      onLeaseState?.("settled");
      return { kind: "ok", value: next };
    }
    if (request.kind !== "read" && request.kind !== "write") throw new FilesystemError(58);
    const count = Math.min(
      PAGE,
      request.spans.reduce((total, span) => total + span.length, 0),
    );
    if (request.kind === "read") {
      const bytes: Uint8Array = await this.request(operation, "read", [
        resource.handle,
        count,
        position,
      ]);
      lease?.commit(position + bytes.length);
      if (lease) onLeaseState?.("settled");
      this.live();
      this.scatter(request.spans, bytes);
      return { kind: "ok", value: bytes.length };
    }
    const data = this.gather(request.spans, count);
    const append = lease?.append === true;
    const result = await this.request(
      operation,
      append ? "append" : "write",
      [resource.handle, position],
      data,
      lease
        ? {
            lease,
            commit: (committed) => {
              const committedWritten: number = append ? committed.written : committed;
              lease.commit(append ? committed.offset : position + committedWritten);
            },
            onState: onLeaseState,
          }
        : undefined,
    );
    const written: number = append ? result.written : result;
    this.live();
    return { kind: "ok", value: written };
  }

  private async request(
    operation: Operation,
    name: string,
    args: unknown[],
    data?: Uint8Array,
    writeLease?: {
      lease: AsyncFileOffsetLease;
      commit: (value: any) => void;
      onState?: (state: "settled" | "deferred") => void;
    },
  ) {
    this.live();
    try {
      const pending = this.remoteCall(operation, name, args, data);
      this.remote.add(pending);
      let value: any;
      try {
        value = await pending;
      } finally {
        this.remote.delete(pending);
      }
      if (writeLease) {
        writeLease.commit(value);
        writeLease.onState?.("settled");
      }
      return value;
    } catch (error) {
      if (!isRevoked(this.options.filesystem.connection)) throw error;
      // Revocation fences the lane; its in-flight call surfaces as a cancellation.
      this.cancelAll();
      if (error instanceof FilesystemError) throw error;
      throw new FilesystemError(11);
    }
  }

  private remoteCall(
    operation: Operation,
    name: string,
    args: unknown[],
    data?: Uint8Array,
  ): Promise<any> {
    const fs = this.options.filesystem;
    const client = this.threadClients.get(operation.tid)?.client;
    const bytes = data ?? new Uint8Array(0);
    if (name === "stat") return fs.statAsync(args[0] as number, client);
    if (name === "read")
      return fs.readAsync(args[0] as number, args[1] as number, args[2] as number, client);
    if (name === "write") return fs.writeAsync(args[0] as number, bytes, args[1] as number, client);
    if (name === "append") return fs.appendAsync(args[0] as number, bytes, client);
    return Promise.reject(new FilesystemError(58, `Unsupported thread op: ${name}`));
  }

  /** An inode's stat, or the Preview 1 filetype of a stream with none, as the main writer reports. */
  private async stat(operation: Operation): Promise<ThreadResult> {
    const resource = operation.pin.resource;
    if (resource.kind !== "file" && resource.kind !== "directory")
      return { kind: "ok", value: { stream: filetypes[resource.kind] } };
    if (resource.kind === "file") shareFileResource(resource, this.options.filesystem.connection);
    const value = await this.request(operation, "stat", [resource.handle]);
    this.live();
    return { kind: "ok", value };
  }

  /** POSIX `umask` on the process's one live mask, which this thread shares with its siblings. */
  private async umask(tid: number, mask: number): Promise<ThreadResult> {
    const client = this.threadClients.get(tid)?.client ?? this.options.filesystem.client;
    try {
      return { kind: "ok", value: await client.umask(mask) };
    } catch (error) {
      return this.ioError(error);
    }
  }

  private async stream(operation: Operation): Promise<ThreadResult> {
    const resource = operation.pin.resource;
    const request = operation.request;
    if (resource.kind === "file" || resource.kind === "directory") throw new FilesystemError(58);
    if (request.kind !== "read" && request.kind !== "write") throw new FilesystemError(58);
    if (request.position !== undefined) throw new FilesystemError(70);
    const attempt = request.kind === "read" ? resource.tryRead : resource.tryWrite;
    if (!attempt) throw new FilesystemError(58);
    for (;;) {
      this.live();
      const observed = resource.notification ? atomicsLoad(resource.notification, 0) : 0;
      const chunks = request.spans.map((span) => this.span(span));
      const result = attempt.call(resource, chunks);
      if (result !== -6 || (operation.fdflags & 4) !== 0)
        return result < 0 ? { kind: "error", errno: -result } : { kind: "ok", value: result };
      if (!resource.notification) throw new FilesystemError(58);
      await this.wait(resource.notification, observed);
    }
  }

  private async wait(word: Int32Array, observed: number): Promise<void> {
    const waiting = atomicsWaitAsyncFor(word, 0, observed, 10);
    if (waiting.async) await waiting.value;
    else await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }

  private rights({ pin, request }: Operation): void {
    const right = operationRight(request.kind);
    if ((pin.rightsBase & right) !== right) throw new FilesystemError(76);
    if (
      "position" in request &&
      request.position !== undefined &&
      !(pin.rightsBase & RIGHT_FD_SEEK)
    )
      throw new FilesystemError(76);
  }

  private span({ address, length }: GuestSpan): Uint8Array {
    const buffer = this.options.memory.buffer;
    if (
      !Number.isSafeInteger(address) ||
      address < 0 ||
      !Number.isSafeInteger(length) ||
      length < 0 ||
      address > buffer.byteLength - length
    )
      throw new FilesystemError(21);
    return new Uint8Array(buffer, address, length);
  }

  private position(value: number): void {
    if (!Number.isSafeInteger(value) || value < 0) throw new FilesystemError(28);
  }

  private gather(spans: readonly GuestSpan[], count: number): Uint8Array {
    const bytes = new Uint8Array(count);
    let at = 0;
    for (const span of spans) {
      const part = this.span(span).subarray(0, count - at);
      bytes.set(part, at);
      at += part.length;
      if (at === count) break;
    }
    return bytes;
  }

  private scatter(spans: readonly GuestSpan[], bytes: Uint8Array): void {
    let at = 0;
    for (const span of spans) {
      const target = this.span(span);
      const part = bytes.subarray(at, at + target.length);
      target.set(part);
      at += part.length;
      if (at === bytes.length) break;
    }
  }

  private async retire(operation: Operation): Promise<void> {
    try {
      await this.retirement;
    } catch (error) {
      operation.retained = true;
      throw error;
    }
  }

  private live(): void {
    if (isRevoked(this.options.filesystem.connection)) this.cancelAll();
    if (this.phase !== "open") throw new FilesystemError(11);
  }

  private ioError(error: unknown): ThreadResult {
    if (error instanceof FilesystemError) return { kind: "error", errno: error.errno };
    throw error;
  }
}
