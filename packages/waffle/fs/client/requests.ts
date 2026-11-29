import type { OperationWriter } from "../../browser/operations/writer.js";
import type { LockWaitControl, ResolvedPath } from "../../core/filesystem.js";
import {
  Int32ArrayConstructor,
  arrayAppend,
  atomicsLoad,
  atomicsNotify,
  atomicsWait,
  isInstance,
  mapDelete,
  mapForEach,
  mapGet,
  mapSet,
  mapSize,
  typedArrayLength,
} from "../../proc/intrinsics/core.ts";
import {
  ArrayBufferConstructor,
  PromiseConstructor,
  RangeErrorConstructor,
  SetConstructor,
  Uint8ArrayConstructor,
  afterNativePromise,
  atomicsWaitAsync,
  cancelTimeout,
  mapClear,
  scheduleTimeout,
  setAdd,
  setDelete,
  setForEach,
  setHas,
  symbolIterator,
  typedArraySet,
  typedArraySubarray,
} from "../../proc/intrinsics/host.ts";
import type { FilesystemClient } from "../client.js";
import {
  HEADER,
  PAGE,
  SIGNAL_TRANSPORT,
  FilesystemError,
  type FilesystemSection,
  State,
  isRevoked,
  pack,
  unpack,
  wake,
  wakeTransport,
  type FilesystemConnection,
} from "../protocol.js";
import type { PublicationAdmission } from "../publication.js";
import {
  FilesystemTransportError,
  REQUEST_CLIENT,
  REQUEST_INLINE_BYTES,
  REQUEST_SERVICE,
  cancelRequestBuffer,
  closeRequestMemory,
  releaseRequestBuffer,
  requestBytes,
  requestCancelled,
  requestCells,
  requestMemoryExhausted,
  requestMemoryRetired,
  requestMemoryRetirementError,
  requestTransportError,
  type FilesystemRequestAllocator,
  type FilesystemRequestBuffer,
} from "../request-memory.js";

interface CompletionClient {
  readonly connection: FilesystemConnection;
  readonly signal: Int32Array;
  readonly completions: Map<number, FilesystemCompletion>;
  transportError(): FilesystemTransportError | undefined;
  cancelPublication(admission: PublicationAdmission): void;
  watchRevocation(): void;
  watchBackendSettlement(): void;
  call(operation: string, args: unknown[]): any;
  submit(operation: string, args: unknown[]): FilesystemCompletion;
}

const mathMin = Math.min;
const mathMax = Math.max;
const numberIsSafeInteger = Number.isSafeInteger;

/** Physical response room is at most one page; a larger result completes through overflow. */
function validateResponseCapacity(capacity: number): number {
  if (!numberIsSafeInteger(capacity) || capacity < 0) throw new FilesystemError(28);
  return capacity;
}
function privateInput(
  length: number,
  input: Uint8Array,
  data: Uint8Array,
  inputLength: number,
): ArrayBuffer {
  let payload: ArrayBuffer;
  try {
    payload = new ArrayBufferConstructor(length);
  } catch (error) {
    if (error instanceof RangeErrorConstructor) throw requestMemoryExhausted();
    throw error;
  }
  const bytes = new Uint8ArrayConstructor(payload);
  typedArraySet(bytes, input);
  typedArraySet(bytes, data, inputLength);
  return payload;
}
/** A transfer list whose conversion never reaches a guest-replaceable array iterator. */
function transferList(payload: ArrayBuffer): Transferable[] {
  let done = false;
  const iterator = {
    __proto__: null,
    next() {
      const value = done ? undefined : payload;
      const result = { __proto__: null, done, value };
      done = true;
      return result;
    },
  };
  return { __proto__: null, [symbolIterator]: () => iterator } as unknown as Transferable[];
}

type WaitCancellation = { error?: FilesystemError };
let waitForObservedResolve: (
  completion: FilesystemCompletion,
  cancellation: WaitCancellation,
) => ResolvedPath | number;

/** Operations whose inline replies the service keeps nothing for. */
const PLAIN_REPLIES = new SetConstructor([
  "stat",
  "create",
  "write",
  "append",
  "grow",
  "resize",
  "setTimes",
  "setMode",
  "read",
  "readlink",
  "probe",
]);
export class FilesystemCompletion {
  static {
    waitForObservedResolve = (completion, cancellation) => completion.#wait(cancellation);
  }

  private readonly client: CompletionClient;
  readonly cells: Int32Array;
  private changed: (() => void)[] = [];
  private backendWaiters: (() => void)[] = [];
  private cancellations = new SetConstructor<() => void>();
  private decoded: unknown;
  private loading?: Promise<unknown>;
  private consumed = false;
  private released = false;
  /** Whether the service may keep state for this reply until its discard. */
  retained = true;
  constructor(
    readonly id: number,
    readonly buffer: FilesystemRequestBuffer,
    client: FilesystemClient,
    readonly publication?: PublicationAdmission,
  ) {
    this.client = client;
    this.cells = requestCells(buffer);
  }
  get ready(): boolean {
    return (
      !!this.client.transportError() ||
      isRevoked(this.client.connection) ||
      requestCancelled(this.buffer) ||
      atomicsLoad(this.cells, 0) !== State.Pending
    );
  }
  get backendSettled(): boolean {
    if (atomicsLoad(this.cells, 0) !== State.Pending) return true;
    const failure = this.client.transportError();
    if (failure?.reason === "stale") return true;
    try {
      return (
        requestMemoryRetired(this.client.connection.requests) &&
        requestMemoryRetirementError(this.client.connection.requests) === 0
      );
    } catch {
      return true;
    }
  }
  get hasBackendWaiters(): boolean {
    return this.backendWaiters.length > 0;
  }
  get epoch(): number {
    return this.cells[5]!;
  }
  notify(): void {
    const changed = this.changed;
    this.changed = [];
    for (let index = 0; index < changed.length; index++) changed[index]!();
    if (this.backendSettled && this.backendWaiters.length) {
      const waiters = this.backendWaiters;
      this.backendWaiters = [];
      for (let index = 0; index < waiters.length; index++) waiters[index]!();
    }
  }
  cancel(): void {
    if (this.publication) this.client.cancelPublication(this.publication);
    if (requestCancelled(this.buffer)) {
      this.notify();
      return;
    }
    cancelRequestBuffer(this.buffer);
    atomicsNotify(this.cells, 0);
    wake(this.client.connection);
    this.client.connection.port.postMessage({ discard: this.id });
    setForEach(this.cancellations, (cancel) => cancel());
    this.cancellations = new SetConstructor();
    this.notify();
  }
  release(): void {
    if (this.released) return;
    this.released = true;
    // Shared state can be ready before its port notification wakes value(). An unconsumed
    // release cancels that value and notifies its waiters before removing the completion.
    if (!this.consumed) this.cancel();
    else {
      // The service keeps nothing for a plain inline reply, so its discard would do nothing.
      if (this.retained || atomicsLoad(this.cells, 0) !== State.Complete)
        this.client.connection.port.postMessage({ discard: this.id });
      this.notify();
    }
    mapDelete(this.client.completions, this.id);
    releaseRequestBuffer(this.buffer, REQUEST_CLIENT);
    if (!mapSize(this.client.completions)) wake(this.client.connection);
  }
  /** Register a guest-safe callback invoked once the backend itself publishes a terminal state
   * (not early on local revocation or cancellation while the service is still executing). */
  onBackendSettled(callback: () => void): void {
    if (this.backendSettled) {
      callback();
      return;
    }
    arrayAppend(this.backendWaiters, callback);
    this.client.watchRevocation();
    this.client.watchBackendSettlement();
    if (this.backendSettled) this.notify();
  }
  /** If the service already published State.Complete, decode and return the inline result even
   * if local revocation raced after completion. Returns undefined otherwise. */
  tryConsumeCommitted(): any {
    if (this.consumed) return this.decoded;
    if (atomicsLoad(this.cells, 0) !== State.Complete) return undefined;
    const bytes = this.inlineBytes();
    this.decoded = this.decode(bytes);
    this.consumed = true;
    return this.decoded;
  }
  /** Consume a ready inline response without waiting or touching Promise globals. */
  consumeInline(): any {
    this.check();
    if (this.consumed) return this.decoded;
    const bytes = this.inlineBytes();
    this.check();
    this.decoded = this.decode(bytes);
    this.consumed = true;
    return this.decoded;
  }
  /** Release a ready result that the caller does not need, while still delivering failures.
   * This never waits, decodes bytes or requests an overflow transfer. */
  releaseReady(): void {
    if (!this.ready) throw new FilesystemError(6);
    try {
      this.check();
      this.consumed = true;
    } finally {
      this.release();
    }
  }
  /** Release a staged write after this client committed it. Committing is the only use of that
   * completion, and the discard posted here asks the owner to apply the write. */
  releaseCommitted(): void {
    this.consumed = true;
    this.release();
  }
  private check(cancellation?: WaitCancellation): void {
    const failure = this.client.transportError();
    if (failure) throw failure;
    if (
      isRevoked(this.client.connection) ||
      requestCancelled(this.buffer) ||
      this.cells[0] === State.Cancelled
    ) {
      const error = new FilesystemError(11);
      if (cancellation) cancellation.error = error;
      throw error;
    }
    if (this.cells[0] === State.Failed) throw new FilesystemError(this.cells[3]!);
  }
  private decode(bytes: Uint8Array): unknown {
    return this.cells[4] ? bytes : unpack(bytes);
  }
  private inlineBytes(): Uint8Array {
    const size = this.cells[2]!;
    const available = mathMin(size, this.buffer.length - HEADER);
    return new Uint8ArrayConstructor(typedArraySubarray(requestBytes(this.buffer), 0, available));
  }
  wait(): any {
    return this.#wait();
  }
  waitInterruptible(control?: LockWaitControl): any {
    return this.#wait(undefined, control);
  }
  private checkWaitControl(control: LockWaitControl | undefined): void {
    if (!control) return;
    try {
      control.checkActive?.();
    } catch (error) {
      this.cancel();
      throw error;
    }
    if (!control.interruptPending?.()) return;
    this.cancel();
    throw new FilesystemError(27);
  }
  private parkWait(signal: Int32Array, observed: number, control?: LockWaitControl): void {
    if (control?.wait) {
      try {
        control.wait(signal, observed, 10);
      } catch (error) {
        this.cancel();
        throw error;
      }
      return;
    }
    atomicsWait(signal, 0, observed, control?.interruptPending ? 10 : undefined);
  }
  #wait(cancellation?: WaitCancellation, control?: LockWaitControl): any {
    const signal = this.client.signal;
    while (!this.ready) {
      const observed = atomicsLoad(signal, 0);
      this.check(cancellation);
      this.checkWaitControl(control);
      if (!this.ready) this.parkWait(signal, observed, control);
    }
    this.check(cancellation);
    if (this.consumed) return this.decoded;
    const size = this.cells[2]!;
    let bytes = this.inlineBytes();
    if (this.cells[0] === State.Overflow) {
      bytes = new Uint8ArrayConstructor(size);
      for (let at = 0; at < size; at += PAGE) {
        const args = [this.id, at, PAGE];
        const part = cancellation
          ? this.#takeObserved(args, cancellation)
          : this.client.call("take", args);
        bytes.set(part, at);
      }
    }
    this.check(cancellation);
    this.decoded = this.decode(bytes);
    this.consumed = true;
    return this.decoded;
  }
  #takeObserved(args: number[], cancellation: WaitCancellation): Uint8Array {
    const part = this.client.submit("take", args);
    try {
      return part.#wait(cancellation);
    } finally {
      part.release();
    }
  }
  async value(): Promise<any> {
    if (!this.ready)
      await new Promise<void>((resolve) => {
        arrayAppend(this.changed, resolve);
        this.client.watchRevocation();
        // The response may have arrived between the check and registration.
        if (this.ready) this.notify();
      });
    this.check();
    if (this.consumed) return this.decoded;
    // All waiters consume the same overflow transfer; the final take deletes the stored bytes.
    return (this.loading ??= this.load());
  }
  private async load(): Promise<unknown> {
    const size = this.cells[2]!;
    let bytes = this.inlineBytes();
    if (this.cells[0] === State.Overflow) {
      bytes = new Uint8ArrayConstructor(size);
      for (let at = 0; at < size; at += PAGE) {
        const part = this.client.submit("take", [this.id, at, PAGE]);
        const cancel = () => part.cancel();
        setAdd(this.cancellations, cancel);
        try {
          this.check();
          bytes.set(await part.value(), at);
        } finally {
          setDelete(this.cancellations, cancel);
          part.release();
        }
      }
    }
    this.check();
    this.decoded = this.decode(bytes);
    this.consumed = true;
    return this.decoded;
  }
}

export function observeResolveWait(
  completion: FilesystemCompletion,
  writer: OperationWriter,
): ResolvedPath | number {
  const cancellation: WaitCancellation = {};
  writer.begin(completion.id);
  let value: ResolvedPath | number;
  try {
    value = waitForObservedResolve(completion, cancellation);
  } catch (error) {
    if (isInstance(error, FilesystemTransportError)) writer.settle("transportError");
    else if (cancellation.error && error === cancellation.error)
      writer.settle("filesystemCancelled");
    else writer.settle("resolveError");
    throw error;
  }
  writer.settle(
    value && typeof value === "object" && typeof value.parent === "number"
      ? "completed"
      : "resolveError",
  );
  return value;
}

interface RequestHooks {
  revoked(): boolean;
  hasPublication(): boolean;
  createCompletion(
    buffer: FilesystemRequestBuffer,
    publication: PublicationAdmission | undefined,
  ): FilesystemCompletion;
  onDeferredIdle(): void;
}

export class FilesystemRequests {
  readonly signal: Int32Array;
  private readonly transportSignal: Int32Array;
  private watchingRevocation = false;

  constructor(
    private readonly connection: FilesystemConnection,
    private readonly allocator: FilesystemRequestAllocator,
    private readonly completions: Map<number, FilesystemCompletion>,
    private readonly hooks: RequestHooks,
  ) {
    this.signal = new Int32ArrayConstructor(connection.signal, 0, 1);
    this.transportSignal = new Int32ArrayConstructor(connection.signal, SIGNAL_TRANSPORT * 4, 1);
  }

  start(attachSegment: (index: number, buffer: SharedArrayBuffer) => void): void {
    const { connection } = this;
    connection.port.onmessage = ({ data }) => {
      if (data.segment) attachSegment(data.segment, data.buffer);
      else mapGet(this.completions, data.completed)?.notify();
    };
    connection.port.onmessageerror = () => {
      closeRequestMemory(this.allocator.memory);
      wakeTransport(connection);
      mapForEach(this.completions, (completion) => completion.notify());
      connection.port.postMessage({ transportClosed: true });
      connection.port.close();
    };
    connection.port.start();
  }

  transportError(): FilesystemTransportError | undefined {
    return requestTransportError(this.allocator.memory);
  }

  releaseOrdinary(): void {
    mapForEach(this.completions, (completion) => {
      if (!completion.hasBackendWaiters) completion.release();
    });
    this.watchRevocation();
  }

  releaseAll(): void {
    mapForEach(this.completions, (completion) => completion.release());
    mapClear(this.completions);
  }

  /** A single shared-signal waiter handles service death without a port completion message.
   * Normal replies still use the port. The waiter parks on the transport word, or on word 0
   * while a deferred write waits for its backend, and is checked again on each wake; one left
   * parked after the last completion is released serves the next request.
   */
  private deferredWriteCount = 0;
  private deferredWaiters = new SetConstructor<() => void>();
  trackDeferredWrite(completion: FilesystemCompletion, onSettled: () => void): void {
    let done = false;
    this.deferredWriteCount++;
    completion.onBackendSettled(() => {
      if (done) return;
      done = true;
      this.deferredWriteCount--;
      try {
        onSettled();
      } finally {
        if (this.deferredWriteCount === 0) {
          this.notifyDeferredWaiters();
          this.hooks.onDeferredIdle();
        }
      }
    });
  }
  private notifyDeferredWaiters(): void {
    const waiters = this.deferredWaiters;
    this.deferredWaiters = new SetConstructor();
    setForEach(waiters, (waiter) => waiter());
  }
  hasDeferredWrites(): boolean {
    return this.deferredWriteCount > 0;
  }
  /** Wait for deferred direct-disabled writes to settle authoritatively at the backend.
   * With no timeout, waits until every deferred write settles; with a finite timeout, returns
   * true if all settled in time or false if deferred writes are still pending. */
  settleDeferredWrites(timeoutMs?: number): Promise<boolean> {
    if (this.deferredWriteCount === 0)
      return new PromiseConstructor<boolean>((resolve) => resolve(true));
    return new PromiseConstructor<boolean>((resolve) => {
      let finished = false;
      let timer: ReturnType<typeof scheduleTimeout> | undefined;
      const onSettled = () => done(true);
      const done = (settled: boolean) => {
        if (finished) return;
        finished = true;
        if (timer !== undefined) cancelTimeout(timer);
        setDelete(this.deferredWaiters, onSettled);
        resolve(settled);
      };
      if (timeoutMs !== undefined)
        timer = scheduleTimeout(() => done(false), mathMax(1, timeoutMs));
      setAdd(this.deferredWaiters, onSettled);
      if (this.deferredWriteCount === 0) done(true);
    });
  }
  private sweepRevokedCompletions(): boolean {
    let waitingBackend = false;
    mapForEach(this.completions, (completion) => {
      if (!completion.hasBackendWaiters) completion.cancel();
      else if (completion.backendSettled) completion.notify();
      else waitingBackend = true;
    });
    return waitingBackend;
  }
  private notifySettledBackendWaiters(): void {
    mapForEach(this.completions, (completion) => {
      if (completion.hasBackendWaiters && completion.backendSettled) completion.notify();
    });
  }
  watchRevocation(): void {
    if (this.watchingRevocation) return;
    this.watchingRevocation = true;
    this.monitorRevocation();
  }
  /** A deferred write needs the backend's terminal state even if its port reply is lost, and
   * that state wakes word 0 only. Move a waiter parked on the transport word over to it. */
  watchBackendSettlement(): void {
    this.backendWaiterVersion++;
    if (this.revocationWord === this.transportSignal) atomicsNotify(this.transportSignal, 0);
  }
  /** The word the monitor is parked on, or undefined while it runs or is stopped. */
  private revocationWord: Int32Array | undefined;
  /** Bumped by every backend-waiter registration. A pass that saw it change, for example a
   * settlement callback registering the next deferred write, chooses its word again. */
  private backendWaiterVersion = 0;
  private unsettledBackendWaiter(): boolean {
    let found = false;
    mapForEach(this.completions, (completion) => {
      if (completion.hasBackendWaiters && !completion.backendSettled) found = true;
    });
    return found;
  }
  /** Completions arrive as port messages, so the waiter needs only revocation, reap, retirement
   * and transport failure, which all wake SIGNAL_TRANSPORT. Two cases keep word 0: a deferred
   * write's backend settlement publishes only there, and a publication domain's stop wakes
   * nothing itself. */
  private revocationSignal(): Int32Array {
    return this.connection.publication || this.unsettledBackendWaiter()
      ? this.signal
      : this.transportSignal;
  }
  private monitorRevocation(): void {
    const stop = () => {
      this.revocationWord = undefined;
      this.watchingRevocation = false;
    };
    const step = () => {
      this.revocationWord = undefined;
      try {
        while (mapSize(this.completions)) {
          const version = this.backendWaiterVersion;
          const signal = this.revocationSignal();
          const observed = atomicsLoad(signal, 0);
          let waiting = true;
          if (this.hooks.revoked()) waiting = this.sweepRevokedCompletions();
          else this.notifySettledBackendWaiters();
          // Callbacks run above can register waiters; neither park nor stop on a stale choice.
          if (version !== this.backendWaiterVersion) continue;
          if (!waiting || !mapSize(this.completions)) break;
          const parked = atomicsWaitAsync(signal, 0, observed);
          if (parked.async) {
            this.revocationWord = signal;
            afterNativePromise(parked.value, step, stop);
            return;
          }
        }
      } catch {
        // Stop watching if the signal backing is retired or unavailable.
      }
      stop();
    };
    step();
  }

  submit(
    operation: string,
    args: unknown[],
    data: Uint8Array,
    capacity: number,
    publication: PublicationAdmission | undefined,
    section: FilesystemSection,
  ): FilesystemCompletion {
    // An absent admission stays absent: encoding undefined would tag the envelope and send every
    // request down the service's tagged-value decode.
    const input = pack(publication ? { operation, args, publication } : { operation, args });
    section.enter();
    try {
      const completion = this.postRequest(input, data, capacity, publication);
      completion.retained = this.retainsReply(operation);
      return completion;
    } finally {
      section.exit();
    }
  }
  /** The service keeps a reply until its discard for a resolve (its held references), a stage,
   * a walk, a watch, a workspace read and any overflowing reply. Only these operations are known
   * to keep nothing for an inline reply; the caller still checks overflow from the reply state. */
  private retainsReply(operation: string): boolean {
    return (
      !setHas(PLAIN_REPLIES, operation) ||
      this.connection.residentPublication !== undefined ||
      this.hooks.hasPublication()
    );
  }
  private postRequest(
    input: Uint8Array,
    data: Uint8Array,
    capacity: number,
    publication?: PublicationAdmission,
  ): FilesystemCompletion {
    const inputLength = typedArrayLength(input);
    const total = inputLength + typedArrayLength(data);
    const privateLength = total > REQUEST_INLINE_BYTES ? total : 0;
    const room = mathMin(validateResponseCapacity(capacity), PAGE);
    const buffer = this.allocator.allocate(
      privateLength ? room : mathMax(total, room),
      privateLength,
    );
    try {
      const completion = this.hooks.createCompletion(buffer, publication);
      completion.cells[1] = inputLength;
      completion.cells[2] = total - inputLength;
      const descriptor = {
        id: completion.id,
        generation: buffer.memory.generation,
        offset: buffer.offset,
        length: buffer.length,
      };
      if (!privateLength) {
        typedArraySet(requestBytes(buffer), input);
        typedArraySet(requestBytes(buffer), data, inputLength);
        mapSet(this.completions, completion.id, completion);
        this.connection.port.postMessage(descriptor);
        return completion;
      }
      const payload = privateInput(privateLength, input, data, inputLength);
      mapSet(this.completions, completion.id, completion);
      this.connection.port.postMessage({ ...descriptor, payload }, transferList(payload));
      return completion;
    } catch (error) {
      mapDelete(this.completions, buffer.id);
      releaseRequestBuffer(buffer, REQUEST_CLIENT);
      releaseRequestBuffer(buffer, REQUEST_SERVICE);
      throw error;
    }
  }

  readiness(id: number): { kind: 3; id: number; ready: boolean } | undefined {
    const completion = mapGet(this.completions, id);
    return completion && { kind: 3, id, ready: completion.ready };
  }
}
