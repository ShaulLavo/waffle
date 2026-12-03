import { waitAsync } from "../memory/wait-async.js";
import type { DescriptorTable, Resource } from "../core/descriptors.js";
import { claimFileOffset, shareFileResource } from "../core/open-file.js";
import { fsErrno, type VfsConnection } from "../vfs/runtime-bridge.js";
import { VfsGuestClient } from "../vfs/transport/guest-client.js";
import { CommandStdioError, type CommandInput, type CommandOutput } from "./command.js";
import { isKernelFdResource } from "./filesystem-codec.js";

const READ = 1n << 1n;
const WRITE = 1n << 6n;
const CHUNK = 64 * 1024;

/** Owns every admitted operation, including writes the trusted callback did not await. */
export class CommandStdio {
  readonly stdin: CommandInput;
  readonly stdout: CommandOutput;
  readonly stderr: CommandOutput;
  private readonly connection: VfsConnection | undefined;
  private readonly guest: VfsGuestClient | undefined;
  private readonly importedFds = new Map<number, number>();
  private readonly pending = new Set<Promise<unknown>>();
  private readonly queues = new WeakMap<object, Promise<unknown>>();

  constructor(
    private readonly descriptors: DescriptorTable,
    private readonly abort: AbortSignal,
    connection: VfsConnection | undefined,
  ) {
    this.connection = connection;
    this.guest = connection
      ? new VfsGuestClient({
          laneId: connection.laneId,
          sab: connection.sab,
          doorbellPort: connection.port,
          ownerEpoch: connection.ownerEpoch,
          caller: connection.caller,
        })
      : undefined;
    this.stdin = Object.freeze({ read: () => this.admit(0, () => this.read()) });
    this.stdout = this.output(1);
    this.stderr = this.output(2);
  }

  private output(fd: number): CommandOutput {
    return Object.freeze({ write: (bytes: Uint8Array) => this.admitWrite(fd, bytes) });
  }

  private admitWrite(fd: number, bytes: Uint8Array): Promise<void> {
    try {
      this.check();
      if (!(bytes instanceof Uint8Array)) throw new TypeError("Expected bytes");
      const owned = new Uint8Array(bytes);
      return this.admit(fd, () => this.write(fd, owned));
    } catch (error) {
      return rejected<void>(error);
    }
  }

  private admit<T>(fd: number, operation: () => Promise<T>): Promise<T> {
    try {
      this.check();
      const descriptor = this.descriptors.get(fd);
      if (!descriptor) throw new CommandStdioError("EBADF");
      const previous = this.queues.get(descriptor.description) ?? Promise.resolve();
      const pending = previous.then(operation, operation);
      this.queues.set(descriptor.description, pending);
      this.pending.add(pending);
      void pending.then(
        () => this.pending.delete(pending),
        () => this.pending.delete(pending),
      );
      return pending;
    } catch (error) {
      return rejected<T>(error);
    }
  }

  private check(): void {
    if (this.abort.aborted) throw new CommandStdioError("CANCELED");
  }

  private resource(fd: number, right: bigint): Exclude<Resource, { kind: "directory" }> {
    this.check();
    const descriptor = this.descriptors.get(fd);
    if (!descriptor || !(descriptor.rightsBase & right)) throw new CommandStdioError("EBADF");
    if (descriptor.resource.kind === "directory") throw new CommandStdioError("EBADF");
    return descriptor.resource;
  }

  private async read(): Promise<Uint8Array | null> {
    const bytes = new Uint8Array(CHUNK);
    const count = await this.transfer(0, bytes, false);
    return count ? bytes.subarray(0, count) : null;
  }

  private async write(fd: number, bytes: Uint8Array): Promise<void> {
    let offset = 0;
    while (offset < bytes.length) {
      const count = await this.transfer(fd, bytes.subarray(offset, offset + CHUNK), true);
      if (!count) throw new CommandStdioError("EIO", "Output accepted no bytes");
      offset += count;
    }
    this.resource(fd, WRITE);
  }

  private async transfer(fd: number, bytes: Uint8Array, writing: boolean): Promise<number> {
    for (;;) {
      const resource = this.resource(fd, writing ? WRITE : READ);
      if (resource.kind === "file") {
        return await this.transferAsyncFile(resource, bytes, writing);
      }
      const words = resource.notification ? [resource.notification] : [];
      const observed = words.map((word) => Atomics.load(word, 0));
      const count = writing ? resource.tryWrite?.([bytes]) : resource.tryRead?.([bytes]);
      this.check();
      if (count === undefined) throw new CommandStdioError("EIO", "Nonblocking I/O is unavailable");
      if (count >= 0) return count;
      if (count !== -6) throw stdioError(count);
      if (!words.length) throw new CommandStdioError("EIO", "I/O has no readiness notification");
      await this.wait(words, observed);
    }
  }

  private async resolveKernelFd(transferHandle: number): Promise<number> {
    const existing = this.importedFds.get(transferHandle);
    if (existing !== undefined) return existing;
    if (!this.guest) throw new CommandStdioError("EBADF", "No filesystem connection");
    const fd = await this.guest.importFd(BigInt(transferHandle));
    this.importedFds.set(transferHandle, fd);
    return fd;
  }

  private async transferAsyncFile(
    resource: Extract<Resource, { kind: "file" }>,
    bytes: Uint8Array,
    writing: boolean,
  ): Promise<number> {
    const guest = this.guest;
    const connection = this.connection;
    if (!guest || !connection) {
      throw new CommandStdioError("EBADF", "File descriptor has no filesystem connection");
    }
    shareFileResource(resource, connection);
    for (;;) {
      this.check();
      // Every step holds the filesystem section, reads too: quiescence must not release the
      // connection or the fd record under a pending read. Revocation wakes a parked one.
      const claim = claimFileOffset(resource, true);
      if (claim.kind === "failed") throw stdioError(-claim.errno);
      if (claim.kind === "busy") {
        await this.wait([claim.word], [claim.observed]);
        continue;
      }
      const lease = claim.lease;
      try {
        return await this.runFileIoStep(guest, resource, bytes, writing, lease);
      } catch (error) {
        if (error instanceof CommandStdioError) throw error;
        throw stdioError(-fsErrno(error));
      } finally {
        lease.release();
      }
    }
  }

  private async runFileIoStep(
    guest: VfsGuestClient,
    resource: Extract<Resource, { kind: "file" }>,
    bytes: Uint8Array,
    writing: boolean,
    lease: { readonly append: boolean; readonly position: number; commit(next: number): void },
  ): Promise<number> {
    // An exec successor's fd already sits in its own kernel table, closed by its process
    // teardown; a spawned command still imports its transfer token.
    const kfd = isKernelFdResource(resource)
      ? resource.handle
      : await this.resolveKernelFd(resource.handle);
    if (writing && lease.append) {
      const appended = await guest.appendFd(kfd, bytes);
      lease.commit(appended.offset);
      this.check();
      return appended.written;
    }
    const count = writing
      ? await guest.writev(kfd, [bytes], BigInt(lease.position))
      : await guest.readv(kfd, [bytes], BigInt(lease.position));
    if (count > 0) lease.commit(lease.position + count);
    this.check();
    return count;
  }

  private async wait(words: Int32Array[], observed: number[]): Promise<void> {
    this.check();
    const cancelled = Promise.withResolvers<string>();
    const cancel = () => {
      cancelled.resolve("cancelled");
      for (const word of words) Atomics.notify(word, 0);
    };
    this.abort.addEventListener("abort", cancel, { once: true });
    try {
      const waits = words.map((word, index) => waitAsync(word, 0, observed[index]!).value);
      if (this.abort.aborted) cancel();
      await Promise.race(waits.concat([cancelled.promise]));
      for (const word of words) Atomics.notify(word, 0);
      this.check();
    } finally {
      this.abort.removeEventListener("abort", cancel);
    }
  }

  async settle(): Promise<void> {
    while (this.pending.size) await Promise.allSettled(Array.from(this.pending));
    for (const fd of this.importedFds.values()) {
      await this.guest?.closeFd(fd).catch(() => {});
    }
    this.importedFds.clear();
    this.guest?.close();
  }
}

function stdioError(result: number): CommandStdioError {
  if (result === -64) return new CommandStdioError("EPIPE");
  if (result === -8 || result === -76) return new CommandStdioError("EBADF");
  if (result === -11) return new CommandStdioError("CANCELED");
  return new CommandStdioError("EIO", `I/O failed with errno ${-result}`);
}

function rejected<T>(error: unknown): Promise<T> {
  const pending = Promise.reject<T>(error);
  void pending.catch(() => {});
  return pending;
}
