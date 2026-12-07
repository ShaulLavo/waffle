// Parsed but never executed: deliberately unsafe examples for the static guard.
import type { Descriptor, Stream } from "../../core/descriptors.js";
import type {
  TerminalContext,
  TerminalInput,
  TerminalProcessLifetime,
} from "../../browser/runtime-terminals.js";
import {
  objectDefineProperty,
  objectEntries,
  Int32ArrayConstructor,
  Int32ArrayConstructor as SafeView,
  atomicsLoad,
  typedArrayBuffer,
  typedArraySubarray,
  mapGet,
  MapConstructor,
  postPortMessage as sendCapturedPort,
} from "../../proc/intrinsics.ts";

type PrivateAlias = SharedArrayBuffer;
type NestedAlias = Map<number, Descriptor>;

/** @compileFixture Parsed by the authority guard, never called. */
export function liveTerminalLifetimes(entries: readonly TerminalProcessLifetime[]): void {
  entries.some((lifetime) => {
    lifetime.quiesce();
    return true;
  });
}
/** @compileFixture Parsed by the authority guard, never called. */
export function liveTerminalInputs(inputs: readonly TerminalInput[]): TerminalInput[] {
  return Array.from(inputs);
}
/** @compileFixture Parsed by the authority guard, never called. */
export function liveTerminalContexts(contexts: readonly TerminalContext[]): void {
  for (const context of contexts) void context;
}
/** @compileFixture Parsed by the authority guard, never called. */
export function indexedTerminalLifetimes(entries: readonly TerminalProcessLifetime[]): void {
  for (let index = 0; index < entries.length; index++) entries[index]!.quiesce();
}

/** @compileFixture Parsed by the authority guard, never called. */
export function liveAtomics(buffer: PrivateAlias): number {
  const inferred = new Int32ArrayConstructor(buffer);
  return Atomics.load(inferred, 0);
}
/** @compileFixture Parsed by the authority guard, never called. */
export function liveConstructor(buffer: PrivateAlias): Int32Array {
  return new Int32Array(buffer);
}
/** @compileFixture Parsed by the authority guard, never called. */
export function liveGetter(buffer: PrivateAlias): ArrayBufferLike {
  const inferred = new Int32ArrayConstructor(buffer);
  return inferred.buffer;
}
/** @compileFixture Parsed by the authority guard, never called. */
export function liveSubview(view: Int32Array): Int32Array {
  return view.subarray(1);
}
/** @compileFixture Parsed by the authority guard, never called. */
export function privateMap(entries: NestedAlias): Descriptor | undefined {
  return entries.get(1);
}
/** @compileFixture Parsed by the authority guard, never called. */
export function inferredMap(stream: Stream): boolean {
  const entries = new MapConstructor<number, Stream>();
  entries.set(1, stream);
  return entries.has(1);
}
/** @compileFixture Parsed by the authority guard, never called. */
export function liveIteration(entries: Map<number, Descriptor>): void {
  for (const entry of entries) void entry;
}
/** @compileFixture Parsed by the authority guard, never called. */
export function liveSpread(entries: readonly Descriptor[]): Descriptor[] {
  return [...entries];
}
/** @compileFixture Parsed by the authority guard, never called. */
export function liveArrayMethod(entries: Descriptor[]): Descriptor[] {
  return entries.filter(() => true);
}
/** @compileFixture Parsed by the authority guard, never called. */
export function liveArrayFrom(entries: Descriptor[]): Descriptor[] {
  return Array.from(entries);
}
/** @compileFixture Parsed by the authority guard, never called. */
export function liveReflection(stream: Stream): object {
  return Object.getPrototypeOf(stream);
}
/** @compileFixture Parsed by the authority guard, never called. */
export function liveApply(stream: Stream): unknown {
  return Reflect.apply(stream.read, stream, [[]]);
}
/** @compileFixture Parsed by the authority guard, never called. */
export function liveCall(stream: Stream): number {
  return stream.read.call(stream, []);
}
/** @compileFixture Parsed by the authority guard, never called. */
export function liveBind(stream: Stream): unknown {
  return stream.read.bind(stream);
}
/** @compileFixture Parsed by the authority guard, never called. */
export function liveProxy(stream: Stream): Stream {
  return new Proxy(stream, {});
}
/** @compileFixture Parsed by the authority guard, never called. */
export function species(view: Int32Array): unknown {
  return view.constructor;
}
/** @compileFixture Parsed by the authority guard, never called. */
export function iterator(entries: Descriptor[]): unknown {
  return entries[Symbol.iterator];
}
/** @compileFixture Parsed by the authority guard, never called. */
export function captured(buffer: PrivateAlias): ArrayBufferLike {
  const entries = new MapConstructor<number, Stream>();
  void mapGet(entries, 1);
  const view = new Int32ArrayConstructor(buffer);
  atomicsLoad(view, 0);
  return typedArrayBuffer(typedArraySubarray(view, 1));
}
/** @compileFixture Parsed by the authority guard, never called. */
export function indexed(entries: readonly Descriptor[]): void {
  for (let i = 0; i < entries.length; i++) void entries[i];
}
/** @compileFixture Parsed by the authority guard, never called. */
export function ordinaryPayload(values: string[]): string[] {
  return values.map((value) => value.toUpperCase());
}
/** @compileFixture Parsed by the authority guard, never called. */
export function runtimeMethod(stream: Stream): number {
  return stream.read([]);
}
/** @compileFixture Parsed by the authority guard, never called. */
export function plainObjectSpread(stream: Stream): object {
  return { stream };
}
/** @compileFixture Parsed by the authority guard, never called. */
export function harmlessText(): string {
  return "Atomics.load(privateState); new Proxy(privateState, {})";
}
/** @compileFixture Parsed by the authority guard, never called. */
export function aliasedBuiltin(stream: Stream): object {
  const inspect = Object.getPrototypeOf;
  return inspect(stream);
}
/** @compileFixture Parsed by the authority guard, never called. */
export function aliasedConstructor(buffer: PrivateAlias): Int32Array {
  const View = Int32Array;
  return new View(buffer);
}
/** @compileFixture Parsed by the authority guard, never called. */
export function privateFunctionReceiver(stream: Stream): unknown {
  return stream.read.bind(null);
}
class RuntimeCaller {
  call(_stream: Stream): void {}
}
/** @compileFixture Parsed by the authority guard, never called. */
export function ordinaryNamedCall(stream: Stream): void {
  new RuntimeCaller().call(stream);
}

/** @compileFixture Parsed by the authority guard, never called. */
export function renamedCaptureGetter(buffer: PrivateAlias): ArrayBufferLike {
  return new SafeView(buffer).buffer;
}
/** @compileFixture Parsed by the authority guard, never called. */
export function renamedCaptured(buffer: PrivateAlias): ArrayBufferLike {
  return typedArrayBuffer(new SafeView(buffer));
}

/** @compileFixture Parsed by the authority guard, never called. */
export function livePrototypeCall(view: Int32Array): void {
  Int32Array.prototype.set.call(view, [1]);
}

const nativeDefine = Object.defineProperty;
/** @compileFixture Parsed by the authority guard, never called. */
export function inheritedDescriptor(stream: Stream): void {
  nativeDefine({}, "entry", { value: stream });
}
/** @compileFixture Parsed by the authority guard, never called. */
export function inheritedOptions(): SharedArrayBuffer {
  return new SharedArrayBuffer(4, { maxByteLength: 8 });
}
/** @compileFixture Parsed by the authority guard, never called. */
export function inheritedPropertyMap(): object {
  return Object.create(null, {
    __proto__: null,
    entry: { value: 1 },
  } as unknown as PropertyDescriptorMap);
}
/** @compileFixture Parsed by the authority guard, never called. */
export function inheritedProxyHandler(stream: Stream): Stream {
  return new Proxy(stream, {
    get() {
      return undefined;
    },
  });
}
/** @compileFixture Parsed by the authority guard, never called. */
export function liveIdentity(): string {
  return crypto.randomUUID();
}
/** @compileFixture Parsed by the authority guard, never called. */
export function liveMessage(
  host: import("../../browser/worker.js").RuntimeWorkerHost,
  message: import("../../browser/worker.js").RuntimeWorkerMessage,
): void {
  host.postMessage(message);
}
/** @compileFixture Parsed by the authority guard, never called. */
export function liveGlobalMessage(): void {
  globalThis.postMessage(0);
}
/** @compileFixture Parsed by the authority guard, never called. */
export function liveSelfMessage(): void {
  self.postMessage(0);
}
/** @compileFixture Parsed by the authority guard, never called. */
export function liveTypedPortMessage(port: MessagePort): void {
  port.postMessage(0);
}
/** @compileFixture Parsed by the authority guard, never called. */
export function liveWorkerConstructor(): Worker {
  return new Worker("./worker.js");
}
/** @compileFixture Parsed by the authority guard, never called. */
export function liveQualifiedWorkerConstructor(): Worker {
  return new self["Worker"]("./worker.js");
}
/** @compileFixture Parsed by the authority guard, never called. */
export function aliasedWorkerGlobal(): void {
  const scope = self;
  scope.postMessage(0);
}
/** @compileFixture Parsed by the authority guard, never called. */
export function destructuredWorkerGlobal(): void {
  const { postMessage: send } = self;
  send.call(self, 0);
}
/** @compileFixture Parsed by the authority guard, never called. */
export function livePortCall(port: MessagePort): void {
  port.postMessage.call(port, 0);
}
/** @compileFixture Parsed by the authority guard, never called. */
export function livePortApply(port: MessagePort): void {
  port.postMessage.apply(port, [0]);
}
/** @compileFixture Parsed by the authority guard, never called. */
export function liveReflectWorker(): Worker {
  return Reflect.construct(Worker, ["./worker.js"]);
}
/** @compileFixture Parsed by the authority guard, never called. */
export function typeAliasDoesNotShadow(): void {
  type postMessage = typeof globalThis.postMessage;
  const captured: postMessage = globalThis.postMessage;
  void captured;
  postMessage(0);
}
/** @compileFixture Parsed by the authority guard, never called. */
export function destructuredOwnedTransport(port: { postMessage(value: number): void }): void {
  const { postMessage } = port;
  postMessage(0);
}
/** @compileFixture Parsed by the authority guard, never called. */
export function liveMessageAfterCatch(): void {
  try {
    throw new Error("fixture");
  } catch (postMessage) {
    if (typeof postMessage === "function") postMessage(1);
  }
  postMessage(0);
}
/** @compileFixture Parsed by the authority guard, never called. */
export function reassignedTransportAlias(sender: { postMessage(value: number): void }): void {
  let scope: { postMessage(value: number): void } = self;
  void scope;
  scope = sender;
  scope.postMessage(0);
}
/** @compileFixture Parsed by the authority guard, never called. */
export function reassignedPortAlias(
  port: MessagePort | { postMessage(value: number): void },
  sender: { postMessage(value: number): void },
): void {
  let target = port;
  void target;
  target = sender;
  target.postMessage(0);
}
/** @compileFixture Parsed by the authority guard, never called. */
export function liveReflectApply(): void {
  Reflect.apply(postMessage, self, [0]);
}
/** @compileFixture Parsed by the authority guard, never called. */
export function liveQualifiedSelfMessage(): void {
  globalThis.self.postMessage(0);
}
/** @compileFixture Parsed by the authority guard, never called. */
export function liveAnnotatedPortAlias(port: MessagePort): void {
  let target = port;
  target = port;
  const selected: MessagePort = target;
  selected.postMessage(0);
}
/** @compileFixture Parsed by the authority guard, never called. */
export function liveAssertedPortAlias(port: MessagePort): void {
  let target = port;
  target = port;
  (target as MessagePort).postMessage(0);
}
/** @compileFixture Parsed by the authority guard, never called. */
export function liveRepeatedGlobalQualifier(): void {
  globalThis.globalThis.self.postMessage(0);
}
/** @compileFixture Parsed by the authority guard, never called. */
export function liveQualifiedReflectApply(): void {
  globalThis.Reflect.apply(self.postMessage, self, [0]);
}
/** @compileFixture Parsed by the authority guard, never called. */
export function liveMessageAfterFor(send: (value: number) => void): void {
  for (let postMessage: typeof send | undefined = send; postMessage; postMessage = undefined)
    postMessage(1);
  postMessage(0);
}
/** @compileFixture Parsed by the authority guard, never called. */
export function liveMessageAfterForIn(keys: object): void {
  for (const postMessage in keys) void postMessage;
  postMessage(0);
}
/** @compileFixture Parsed by the authority guard, never called. */
export function liveMessageAfterForOf(callbacks: readonly ((value: number) => void)[]): void {
  for (const postMessage of callbacks) postMessage(1);
  postMessage(0);
}
/** @compileFixture Parsed by the authority guard, never called. */
export function liveMessageAfterSwitch(key: number, send: (value: number) => void): void {
  switch (key) {
    case 0:
      const postMessage = send;
      postMessage(1);
      break;
    case 1:
      return void (() => postMessage(2));
  }
  postMessage(0);
}
/** @compileFixture Parsed by the authority guard, never called. */
export function liveMessageAfterLabel(send: (value: number) => void): void {
  block: {
    const postMessage = send;
    postMessage(1);
    break block;
  }
  postMessage(0);
}
/** @compileFixture Parsed by the authority guard, never called. */
export function liveMessageOutsideParameter(send: (value: number) => void): void {
  function forward(postMessage: (value: number) => void) {
    postMessage(1);
  }
  forward(send);
  postMessage(0);
}
/** @compileFixture Parsed by the authority guard, never called. */
export function liveAfterNamedFunction(): void {
  const local = function postMessage(value: number): void {
    if (value > 0) postMessage(value - 1);
  };
  local(2);
  postMessage(0);
}
/** @compileFixture Parsed by the authority guard, never called. */
export function liveAfterNamedClass(): Worker {
  const Local = class Worker {
    make() {
      return new Worker();
    }
  };
  void Local;
  return new Worker("./worker.js");
}
/** @compileFixture Parsed by the authority guard, never called. */
export function liveMessageInsideClass(): object {
  return new (class {
    postMessage(): void {
      postMessage(0);
    }
  })();
}
/** @compileFixture Parsed by the authority guard, never called. */
export function liveCapturedFunctionBind(stream: Stream): unknown {
  const callback = () => stream.read;
  return callback.bind(null);
}
/** @compileFixture Parsed by the authority guard, never called. */
export function localFunctionParameterBind(): unknown {
  const callback = (stream: Stream) => stream.read;
  return callback.bind(null);
}
/** @compileFixture Parsed by the authority guard, never called. */
export function capturedPortMessage(port: MessagePort): void {
  sendCapturedPort(port, 0);
}
/** @compileFixture Parsed by the authority guard, never called. */
export function ownedTransportMessage(port: { postMessage(value: number): void }): void {
  port.postMessage(0);
}
/** @compileFixture Parsed by the authority guard, never called. */
export function capturedDescriptor(stream: Stream): void {
  const descriptor = { __proto__: null, value: stream, writable: true };
  objectDefineProperty({}, "entry", descriptor);
}

/** @compileFixture Parsed by the authority guard, never called. */
export function privateArrayBinding(entries: readonly Descriptor[]): void {
  const [entry] = entries;
  void entry;
}
/** @compileFixture Parsed by the authority guard, never called. */
export function privateParameterBinding([entry]: readonly Descriptor[]): void {
  void entry;
}
/** @compileFixture Parsed by the authority guard, never called. */
export function privateCallbackBinding(callback: () => void): void {
  const entries = objectEntries({ callback });
  const [name, value] = entries[0]!;
  void name;
  void value;
}
/** @compileFixture Parsed by the authority guard, never called. */
export function privateImportBinding(imports: WebAssembly.Imports): void {
  const entries = objectEntries(imports);
  const [name, namespace] = entries[0]!;
  void name;
  void namespace;
}
/** @compileFixture Parsed by the authority guard, never called. */
export function ordinaryArrayBinding(entries: readonly string[]): void {
  const [entry] = entries;
  void entry;
}

/** @compileFixture Parsed by the authority guard, never called. */
export function liveObservationToken(
  transfer: import("../../proc/observation.js").ProcessObservationTransfer,
): bigint {
  return Atomics.load(new BigInt64Array(transfer.lifetime), 1);
}
/** @compileFixture Parsed by the authority guard, never called. */
export function liveObservationIteration(
  observers: readonly import("../../proc/observation.js").ProcessObserver[],
): void {
  observers.forEach((observer) => observer.read());
}

interface DescriptorSlotEntry {
  readonly fd: number;
  readonly descriptor: Descriptor;
}
/** @compileFixture Parsed by the authority guard, never called. */
export function liveDescriptorEntrySort(entries: DescriptorSlotEntry[]): void {
  entries.sort((left, right) => left.fd - right.fd);
}
