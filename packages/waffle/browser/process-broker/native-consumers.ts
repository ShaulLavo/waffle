import type { MemberLease } from "../../group/state.js";
import { atomicsLoad, BigInt64ArrayConstructor, reflectApply } from "../../proc/intrinsics.js";
import { captureNativeReturn, type ProcessObservationTransfer } from "../../proc/observation.js";
import type { TerminalProcessLifetime } from "../../proc/terminal-lifetime.js";
import type { ProcessHandle } from "../../proc/types.js";

export async function settleStop(
  stop: () => void | Promise<void>,
  errors: unknown[],
): Promise<void> {
  try {
    await stop();
  } catch (error) {
    errors.push(error);
  }
}

/** One accepted adapter entry, including wrappers around the borrowed native Worker handle. */
export function ownedAdapterHandle(handle: ProcessHandle): ProcessHandle {
  let stopping: Promise<void> | undefined;
  const terminate = handle.terminate.bind(handle);
  return {
    terminate() {
      if (stopping) return stopping;
      const stopped = Promise.withResolvers<void>();
      stopping = stopped.promise;
      try {
        stopped.resolve(terminate());
      } catch (error) {
        stopped.reject(error);
      }
      return stopping;
    },
  };
}

export class NativeObservationOwner {
  private readonly publish: () => void;
  private readonly key: string;
  private readonly stops = new Set<ProcessHandle>();
  private readonly finished = Promise.withResolvers<void>();
  private failure: { error: unknown } | undefined;
  private consumers = 0;
  private closed = false;
  private admitted = false;
  #completed = false;
  get completed(): boolean {
    return this.#completed;
  }
  constructor(
    transfer: ProcessObservationTransfer,
    private readonly onComplete: () => void,
    execution: boolean,
  ) {
    this.admitted = execution;
    this.publish = captureNativeReturn(transfer);
    this.key = observationKey(transfer);
    void this.finished.promise.catch(() => {});
  }
  matches(transfer: ProcessObservationTransfer): boolean {
    return this.key === observationKey(transfer);
  }
  acceptExecution(): void {
    this.admitted = true;
  }
  join(): Promise<void> {
    return this.finished.promise;
  }
  fail(error: unknown): void {
    this.failure ??= { error };
    this.finished.reject(error);
  }
  acquire(): () => void {
    if (this.closed) throw new Error("Process native consumer admission is closed");
    this.admitted = true;
    this.consumers++;
    let returned = false;
    return () => {
      if (returned) return;
      returned = true;
      this.consumers--;
      this.complete();
    };
  }
  addStop(handle: ProcessHandle): void {
    this.stops.add(handle);
  }
  removeStop(handle: ProcessHandle): void {
    this.stops.delete(handle);
  }
  async stopAll(): Promise<unknown[]> {
    this.close();
    const results = await Promise.allSettled(
      Array.from(this.stops, (handle) => Promise.resolve().then(() => handle.terminate())),
    );
    const failures = results.filter((result) => result.status === "rejected");
    const errors = failures.map((result) => result.reason);
    if (this.failure && !errors.includes(this.failure.error)) errors.push(this.failure.error);
    if (!errors.length && this.consumers !== 0)
      errors.push(new Error("Process native consumers remain pending"));
    return errors;
  }
  close(): void {
    this.closed = true;
    if (!this.admitted) {
      this.finished.resolve();
      this.onComplete();
      return;
    }
    this.complete();
  }
  private complete(): void {
    if (!this.closed || this.consumers !== 0 || this.completed) return;
    this.publish();
    this.#completed = true;
    this.finished.resolve();
    this.onComplete();
  }
}
export interface NativeStopHandle extends ProcessHandle {
  bindGroup(lease: MemberLease): void;
  membership(): MemberLease | undefined;
  imageReturned(): void;
  acknowledgeReturn(): void;
}
type NativeStopState =
  | { kind: "invoking"; reentrant?: ReturnType<typeof Promise.withResolvers<void>> }
  | { kind: "returned"; result: void | Promise<void> };
function ignoreNativeStopRejection(): void {}
export function nativeStopHandle(
  handle: ProcessHandle,
  terminal: TerminalProcessLifetime | undefined,
  returned: (() => void) | undefined,
  closeAdmission?: () => void,
  failed?: (error: unknown) => void,
): NativeStopHandle {
  const terminate = handle.terminate;
  let state: NativeStopState | undefined;
  let group: MemberLease | undefined;
  let groupBound = false;
  let attempted = false;
  const invoke = (): void | Promise<void> => {
    try {
      return reflectApply(terminate, handle, []) as void | Promise<void>;
    } finally {
      attempted = true;
      group?.stopRequested();
    }
  };
  return {
    membership: () => group,
    bindGroup(lease) {
      if (groupBound) throw new Error("native consumer already has a memory group binding");
      groupBound = true;
      group = lease;
      if (attempted) group.stopRequested();
    },
    imageReturned() {
      if (state) return;
      state = { kind: "returned", result: undefined };
      returned?.();
      group = undefined;
    },
    acknowledgeReturn() {
      // A reentrant acknowledgement cannot erase a stop still invoking, pending or failed.
      if (state) return;
      state = { kind: "returned", result: undefined };
      closeAdmission?.();
      returned?.();
      terminal?.stopped();
      group = undefined;
    },
    terminate() {
      if (state?.kind === "returned") return state.result;
      if (state) {
        state.reentrant ??= Promise.withResolvers<void>();
        void state.reentrant.promise.catch(ignoreNativeStopRejection);
        return state.reentrant.promise;
      }
      const invoking: Extract<NativeStopState, { kind: "invoking" }> = { kind: "invoking" };
      state = invoking;
      const complete = () => {
        returned?.();
        terminal?.stopped();
        invoking.reentrant?.resolve();
        group = undefined;
      };
      const reject = (error: unknown): never => {
        group?.failed();
        failed?.(error);
        invoking.reentrant?.reject(error);
        throw error;
      };
      try {
        closeAdmission?.();
        const result = invoke();
        if (result)
          return (state = {
            kind: "returned",
            result: result.then(complete).catch(reject),
          }).result;
        complete();
        state = { kind: "returned", result: undefined };
      } catch (error) {
        group?.failed();
        failed?.(error);
        invoking.reentrant?.reject(error);
        const result = Promise.reject(error);
        void result.catch(ignoreNativeStopRejection);
        state = { kind: "returned", result };
        throw error;
      }
    },
  };
}

export function observationKey(transfer: ProcessObservationTransfer): string {
  if (transfer.kind === "standalone") return `standalone:${transfer.domain}:${transfer.pid}`;
  const domain = atomicsLoad(new BigInt64ArrayConstructor(transfer.directory, 8, 1), 0);
  return `directory:${domain}:${transfer.slot}:${transfer.pid}`;
}

export class NativeReturnFollowers {
  private state: { kind: "pending"; callbacks: (() => void)[] } | { kind: "returned" } = {
    kind: "pending",
    callbacks: [],
  };
  follow(callback: () => void): void {
    if (this.state.kind === "returned") return callback();
    this.state.callbacks.push(callback);
  }
  returned(): void {
    if (this.state.kind === "returned") return;
    const callbacks = this.state.callbacks;
    this.state = { kind: "returned" };
    for (let index = 0; index < callbacks.length; index++) callbacks[index]!();
  }
}
