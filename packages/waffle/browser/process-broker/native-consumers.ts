import type { MemberLease } from "../../group/state.js";
import { captureNativeReturn, type ProcessObservationSource } from "../../proc/observation.js";
import { ObservationSourceKind, type ProcessHandle } from "../../proc/types.js";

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
  private publish: (() => void) | undefined;
  private readonly key: string;
  private readonly stops = new Set<ProcessHandle>();
  private readonly finished = Promise.withResolvers<void>();
  private failure: { error: unknown } | undefined;
  private consumers = 0;
  private closed = false;
  private admitted = false;
  private deferNativeReturn = false;
  private abandoned = false;
  #completed = false;
  get completed(): boolean {
    return this.#completed;
  }
  get deferred(): boolean {
    return this.deferNativeReturn;
  }
  constructor(
    transfer: ProcessObservationSource,
    private readonly onComplete: () => void,
    execution: boolean,
  ) {
    this.admitted = execution;
    this.publish = captureNativeReturn(transfer);
    this.key = observationKey(transfer);
    void this.finished.promise.catch(() => {});
  }
  matches(transfer: ProcessObservationSource): boolean {
    return this.key === observationKey(transfer);
  }
  acceptExecution(): void {
    this.admitted = true;
  }
  setDeferred(deferred: boolean): void {
    if (this.#completed || this.abandoned) return;
    this.deferNativeReturn = deferred;
    if (!deferred) this.complete();
  }
  publishNativeReturn(): void {
    if (this.#completed || this.abandoned) return;
    this.closed = true;
    if (this.consumers !== 0) {
      if (this.deferNativeReturn) throw new Error("Process native consumers remain pending");
      return;
    }
    this.deferNativeReturn = false;
    this.complete();
  }
  /** Drop captured references and remove from tracking without writing word 78. */
  abandon(): void {
    if (this.#completed || this.abandoned) return;
    this.abandoned = true;
    this.deferNativeReturn = false;
    this.publish = undefined;
    this.closed = true;
    this.complete();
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
    if (this.#completed || this.abandoned) return;
    if (!this.admitted) {
      this.finished.resolve();
      if (!this.deferNativeReturn) this.onComplete();
      return;
    }
    this.complete();
  }
  private complete(): void {
    if (!this.closed || this.consumers !== 0 || this.#completed) return;
    if (this.abandoned) {
      this.#completed = true;
      this.finished.resolve();
      this.onComplete();
      return;
    }
    if (this.deferNativeReturn) {
      this.finished.resolve();
      return;
    }
    const publish = this.publish;
    this.publish = undefined;
    this.#completed = true;
    publish?.();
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
  returned: (() => void) | undefined,
  closeAdmission?: () => void,
  failed?: (error: unknown) => void,
): NativeStopHandle {
  const terminate = handle.terminate;
  let state: NativeStopState | undefined;
  let group: MemberLease | undefined;
  let groupBound = false;
  let attempted = false;
  /** What the native `terminate` returned; a bound root's group reads it as the thread's end. */
  let terminated: void | Promise<void>;
  const invoke = (): void | Promise<void> => {
    try {
      return (terminated = Reflect.apply(terminate, handle, []) as void | Promise<void>);
    } finally {
      attempted = true;
      group?.stopRequested(terminated);
    }
  };
  return {
    membership: () => group,
    bindGroup(lease) {
      if (groupBound) throw new Error("native consumer already has a memory group binding");
      groupBound = true;
      group = lease;
      if (attempted) group.stopRequested(terminated);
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

export function observationKey(transfer: ProcessObservationSource): string {
  if (transfer.kind === ObservationSourceKind.STANDALONE)
    return `standalone:${transfer.domain}:${transfer.pid}`;
  const domain = Atomics.load(new BigInt64Array(transfer.directory, 8, 1), 0);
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
