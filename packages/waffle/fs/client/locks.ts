import type {
  FileHandle,
  FileLockConflict,
  FileLockRange,
  FileLockSystem,
  LockWaitControl,
} from "../../core/filesystem.js";
import { ExecutionUnwind } from "../../core/unwind.js";
import { arrayAppend, isInstance } from "../../proc/intrinsics/core.ts";
import { cancelTimeout, scheduleTimeout } from "../../proc/intrinsics/host.ts";
import { errno } from "../protocol.js";
import type { FilesystemCompletion } from "./requests.js";

function isTerminalLockReleaseErrno(code: number): boolean {
  // Non-retryable release outcomes (already gone, bad fd, unsupported, revoked/cancelled/reset).
  return (
    code === 2 ||
    code === 8 ||
    code === 11 ||
    code === 15 ||
    code === 28 ||
    code === 44 ||
    code === 58
  );
}

function clientLocks(
  owner: number,
  call: (operation: string, args: unknown[], control?: LockWaitControl) => any,
  release: (operation: "lockReleaseOfd" | "lockReleasePosix", args: unknown[]) => void,
  hasActivePosixLocks: () => boolean,
): FileLockSystem {
  return {
    owner,
    flock: (handle, ofdId, operation, control) => {
      try {
        return call("lockFlock", [handle, ofdId, operation], control);
      } catch (error) {
        if (isInstance(error, ExecutionUnwind)) throw error;
        return errno(error);
      }
    },
    setRangeLock: (handle, ofdId, pid, range: FileLockRange, blocking, control) => {
      try {
        return call(
          "lockRange",
          [handle, ofdId ?? null, pid, range.type, range.start, range.len, blocking],
          blocking ? control : undefined,
        );
      } catch (error) {
        if (isInstance(error, ExecutionUnwind)) throw error;
        return errno(error);
      }
    },
    getRangeLock: (handle, ofdId, range: FileLockRange): FileLockConflict | number => {
      try {
        return call("lockGetRange", [handle, ofdId ?? null, range.type, range.start, range.len]);
      } catch (error) {
        return errno(error);
      }
    },
    releaseOfd: (handle, ofdId, inFlight = false) => {
      release("lockReleaseOfd", [handle, ofdId, inFlight]);
    },
    releasePosix: (handle) => {
      release("lockReleasePosix", [handle]);
    },
    handoffPosix: (successorOwner) => {
      try {
        call("lockHandoffPosix", [successorOwner]);
      } catch {}
    },
    hasActivePosixLocks,
  };
}

interface LockClient {
  readonly connection: { readonly owner: number };
  readonly shared: { posixLockCount(): number };
  retain(handle: FileHandle): void;
  release(handle: FileHandle): void;
  submit(operation: string, args: unknown[]): FilesystemCompletion;
}

export class FilesystemLocks {
  readonly system: FileLockSystem;
  private pendingLockReleases: {
    readonly operation: "lockReleaseOfd" | "lockReleasePosix";
    readonly args: unknown[];
    readonly retainedHandle?: number;
  }[] = [];
  private lockReleaseTimer?: ReturnType<typeof scheduleTimeout>;
  private flushingLockReleases = false;

  constructor(
    private readonly client: LockClient,
    private readonly revoked: () => boolean,
  ) {
    this.system = clientLocks(
      client.connection.owner,
      (operation, args, control) => this.call(operation, args, control),
      (operation, args) => this.enqueueLockRelease(operation, args),
      () => client.shared.posixLockCount() > 0,
    );
  }

  private call(operation: string, args: unknown[], control?: LockWaitControl): any {
    this.flush();
    const completion = this.client.submit(operation, args);
    try {
      return control ? completion.waitInterruptible(control) : completion.wait();
    } finally {
      completion.release();
    }
  }

  private retainLockReleaseHandle(handle: number): number | undefined {
    if (!Number.isInteger(handle) || handle < 0) return undefined;
    try {
      this.client.retain(handle);
      return handle;
    } catch {
      return undefined;
    }
  }
  private releaseLockReleaseHandle(retainedHandle: number | undefined): void {
    if (retainedHandle === undefined) return;
    try {
      this.client.release(retainedHandle);
    } catch {
      // Session already revoked or disposed; server teardown drops locks.
    }
  }
  private finishNextLockRelease(): void {
    const removed = this.pendingLockReleases.splice(0, 1);
    if (removed.length > 0) this.releaseLockReleaseHandle(removed[0]!.retainedHandle);
  }
  private enqueueLockRelease(
    operation: "lockReleaseOfd" | "lockReleasePosix",
    args: unknown[],
  ): void {
    if (this.revoked()) return;
    const handle = typeof args[0] === "number" ? args[0] : -1;
    const retainedHandle = this.retainLockReleaseHandle(handle);
    arrayAppend(this.pendingLockReleases, { operation, args, retainedHandle });
    this.flush();
  }
  private scheduleLockReleaseRetry(): void {
    if (this.lockReleaseTimer !== undefined || this.revoked()) return;
    this.lockReleaseTimer = scheduleTimeout(() => {
      this.lockReleaseTimer = undefined;
      this.flush();
    }, 1);
  }
  clear(): void {
    const pending = this.pendingLockReleases.splice(0);
    for (let i = 0; i < pending.length; i++)
      this.releaseLockReleaseHandle(pending[i]!.retainedHandle);
    if (this.lockReleaseTimer !== undefined) {
      cancelTimeout(this.lockReleaseTimer);
      this.lockReleaseTimer = undefined;
    }
  }
  private deliverNextLockRelease(): boolean {
    const next = this.pendingLockReleases[0]!;
    let completion: FilesystemCompletion;
    try {
      completion = this.client.submit(next.operation, next.args);
    } catch (error) {
      if (this.revoked() || isTerminalLockReleaseErrno(errno(error))) {
        this.finishNextLockRelease();
        return true;
      }
      this.scheduleLockReleaseRetry();
      return false;
    }
    try {
      completion.wait();
      this.finishNextLockRelease();
      return true;
    } catch (error) {
      if (this.revoked() || isTerminalLockReleaseErrno(errno(error))) {
        this.finishNextLockRelease();
        return true;
      }
      this.scheduleLockReleaseRetry();
      return false;
    } finally {
      completion.release();
    }
  }
  flush(): void {
    if (this.flushingLockReleases || this.pendingLockReleases.length === 0) return;
    if (this.revoked()) {
      this.clear();
      return;
    }
    this.flushingLockReleases = true;
    try {
      while (this.pendingLockReleases.length > 0) {
        if (this.revoked()) {
          this.clear();
          return;
        }
        if (!this.deliverNextLockRelease()) return;
      }
    } finally {
      this.flushingLockReleases = false;
    }
  }
}
