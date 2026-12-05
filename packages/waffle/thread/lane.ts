import {
  readWaitRegistration,
  WAIT_REGISTRATION_WORDS,
  type CapturedWaitRegistration,
} from "../interrupt/wait.ts";
import type { FileStat } from "../core/filesystem.ts";
import {
  scheduleTimeout,
  cancelTimeout,
  scheduleInterval,
  cancelInterval,
  atomicsLoad,
  atomicsStore,
  atomicsNotify,
  atomicsWait,
  Int32ArrayConstructor,
  DataViewConstructor,
  dataViewGetBigUint64,
  dataViewSetBigUint64,
  reflectApply,
  sharedArrayBufferByteLength,
  isSharedArrayBuffer,
  wasmMemoryBuffer,
} from "../proc/intrinsics.ts";
import {
  THREAD_TERMINAL_SIGNAL_BYTES,
  type CallKey,
  type ThreadKey,
  type ThreadOperation,
  type ThreadResult,
} from "./protocol.ts";

const post = MessagePort.prototype.postMessage;
const closePort = MessagePort.prototype.close;
const listen = EventTarget.prototype.addEventListener;
const unlisten = EventTarget.prototype.removeEventListener;
const startPort = MessagePort.prototype.start;
const safeInteger = Number.isSafeInteger;
const number = Number;
const bigint = BigInt;
const MAX_SEQUENCE = 0x7fffffff;
// A stat reply has three 64-bit times at bytes 48, 56 and 64, then the owner uid and gid.
export const THREAD_LANE_BYTES = 80;
const STAT_UID_WORD = 18;
const STAT_GID_WORD = 19;
export const THREAD_GUEST_CONTROL_LAYOUT = {
  waits: WAIT_REGISTRATION_WORDS * Int32ArrayConstructor.BYTES_PER_ELEMENT,
  signal: THREAD_TERMINAL_SIGNAL_BYTES,
  reply: THREAD_LANE_BYTES,
} as const;
export type ThreadRequest = ThreadOperation | { kind: "spawn"; startArg: number };
export interface ThreadLaneTransfer {
  readonly port: MessagePort;
  readonly reply: SharedArrayBuffer;
}
interface LaneMessage {
  sequence: number;
  request: ThreadRequest;
}

/** The aggregate owner admits/counts the call before dispatch and settles it after completion. */
export interface ThreadDispatcher {
  dispatch(call: CallKey, request: ThreadRequest): Promise<ThreadResult>;
}

function cells(reply: SharedArrayBuffer): Int32Array {
  if (!isSharedArrayBuffer(reply) || sharedArrayBufferByteLength(reply) !== THREAD_LANE_BYTES)
    throw new TypeError("thread lane requires private shared reply cells");
  return new Int32ArrayConstructor(reply);
}

/** Ports and reply backing are supplied by the owner, never constructed in a guest. */
export function createThreadLaneOwner(
  options: Readonly<{
    thread: ThreadKey;
    lane: ThreadLaneTransfer;
    dispatcher: ThreadDispatcher;
    terminal(): boolean;
    failed(cause: unknown): void;
  }>,
) {
  const { port, reply } = options.lane;
  const words = cells(reply);
  const view = new DataViewConstructor(reply);
  let sequence = 0;
  let phase: "open" | "retired" = "open";
  let pending: Promise<void> | undefined;

  function retire(): Promise<void> {
    if (phase === "retired") return pending ?? Promise.resolve();
    phase = "retired";
    atomicsStore(words, 1, 1);
    atomicsStore(words, 0, -1);
    atomicsNotify(words, 0);
    reflectApply(unlisten, port, ["message", receive]);
    reflectApply(closePort, port, []);
    return pending ?? Promise.resolve();
  }
  function fail(cause: unknown): void {
    void retire();
    options.failed(cause);
  }
  async function answer(message: LaneMessage): Promise<void> {
    try {
      const result = await options.dispatcher.dispatch(
        { thread: options.thread, sequence: message.sequence },
        message.request,
      );
      if (phase !== "open") return;
      if (options.terminal()) {
        void retire();
        return;
      }
      encodeResult(words, view, result);
      atomicsStore(words, 0, message.sequence);
      atomicsNotify(words, 0);
    } catch (error) {
      fail(error);
    }
  }
  function receive(event: MessageEvent<unknown>): void {
    if (phase !== "open") return;
    if (options.terminal()) {
      void retire();
      return;
    }
    const message = parseMessage(event.data);
    if (!message || message.sequence !== sequence + 1 || pending) {
      fail(new Error("invalid, stale or overlapping thread call"));
      return;
    }
    sequence = message.sequence;
    pending = answer(message).finally(() => {
      pending = undefined;
    });
  }
  reflectApply(listen, port, ["message", receive]);
  reflectApply(startPort, port, []);
  return { retire };
}

function parseMessage(value: unknown): LaneMessage | undefined {
  if (!value || typeof value !== "object" || !("sequence" in value) || !("request" in value))
    return;
  if (
    !safeInteger(value.sequence) ||
    number(value.sequence) < 1 ||
    number(value.sequence) > MAX_SEQUENCE
  )
    return;
  const request = parseRequest(value.request);
  if (request) return { sequence: number(value.sequence), request };
}
function unsigned(value: unknown): value is number {
  return typeof value === "number" && safeInteger(value) && value >= 0 && value <= 0xffffffff;
}
function parseRequest(value: unknown): ThreadRequest | undefined {
  if (!value || typeof value !== "object" || !("kind" in value)) return;
  if (value.kind === "spawn") {
    if ("startArg" in value && unsigned(value.startArg))
      return { kind: "spawn", startArg: value.startArg };
    return;
  }
  if (value.kind === "umask") {
    if ("mask" in value && unsigned(value.mask) && value.mask <= 0o777)
      return { kind: "umask", mask: value.mask };
    return;
  }
  if (!("fd" in value) || !unsigned(value.fd)) return;
  return parseDescriptorOperation(value, value.fd);
}
function parseDescriptorOperation(
  value: object & { kind: unknown },
  fd: number,
): ThreadOperation | undefined {
  if (
    value.kind === "tell" ||
    value.kind === "stat" ||
    value.kind === "fdstat" ||
    value.kind === "close"
  )
    return { kind: value.kind, fd };
  if (value.kind === "seek") return parseSeek(value, fd);
  if (value.kind !== "read" && value.kind !== "write") return;
  if (!("spans" in value) || !Array.isArray(value.spans)) return;
  const spans: { address: number; length: number }[] = [];
  for (const span of value.spans) {
    if (!span || !unsigned(span.address) || !unsigned(span.length)) return;
    spans.push({ address: span.address, length: span.length });
  }
  const position = "position" in value ? value.position : undefined;
  if (
    position !== undefined &&
    (typeof position !== "number" || !safeInteger(position) || position < 0)
  )
    return;
  return { kind: value.kind, fd, spans, ...(position === undefined ? {} : { position }) };
}
function parseSeek(value: object, fd: number): ThreadOperation | undefined {
  if (!("offset" in value) || typeof value.offset !== "number" || !safeInteger(value.offset))
    return;
  if (
    !("whence" in value) ||
    (value.whence !== "set" && value.whence !== "current" && value.whence !== "end")
  )
    return;
  return { kind: "seek", fd, offset: value.offset, whence: value.whence };
}

const kinds: readonly FileStat["kind"][] = ["file", "directory", "socket", "symlink"];
function encodeResult(words: Int32Array, view: DataView, result: ThreadResult): void {
  atomicsStore(words, 2, result.kind === "error" ? result.errno : 0);
  if (result.kind === "error") return;
  if (typeof result.value === "number") {
    atomicsStore(words, 3, 0);
    storeNumber(view, 24, result.value);
    return;
  }
  if ("filetype" in result.value) {
    atomicsStore(words, 3, 2);
    atomicsStore(words, 4, result.value.filetype);
    atomicsStore(words, 5, result.value.flags);
    dataViewSetBigUint64(view, 24, result.value.rightsBase, true);
    dataViewSetBigUint64(view, 32, result.value.rightsInheriting, true);
    return;
  }
  if ("stream" in result.value) {
    atomicsStore(words, 3, 3);
    atomicsStore(words, 4, result.value.stream);
    return;
  }
  const stat = result.value;
  atomicsStore(words, 3, 1);
  atomicsStore(words, 4, kinds.indexOf(stat.kind));
  atomicsStore(words, 5, stat.mode ?? -1);
  storeNumber(view, 24, stat.ino);
  storeNumber(view, 32, stat.nlink);
  storeNumber(view, 40, stat.size);
  dataViewSetBigUint64(view, 48, stat.atime, true);
  dataViewSetBigUint64(view, 56, stat.mtime, true);
  dataViewSetBigUint64(view, 64, stat.ctime, true);
  const owned = stat.uid !== undefined && stat.gid !== undefined;
  atomicsStore(words, STAT_UID_WORD, owned ? stat.uid! : -1);
  atomicsStore(words, STAT_GID_WORD, owned ? stat.gid! : -1);
}
function storeNumber(view: DataView, offset: number, value: number): void {
  if (!safeInteger(value) || value < 0) throw new RangeError("invalid thread service result");
  dataViewSetBigUint64(view, offset, bigint(value), true);
}
function readNumber(view: DataView, offset: number): number {
  return number(dataViewGetBigUint64(view, offset, true));
}
function decodeResult(words: Int32Array, view: DataView): ThreadResult {
  const errno = atomicsLoad(words, 2);
  if (errno) return { kind: "error", errno };
  const tag = atomicsLoad(words, 3);
  if (tag === 0) return { kind: "ok", value: readNumber(view, 24) };
  if (tag === 2)
    return {
      kind: "ok",
      value: {
        filetype: atomicsLoad(words, 4),
        flags: atomicsLoad(words, 5),
        rightsBase: dataViewGetBigUint64(view, 24, true),
        rightsInheriting: dataViewGetBigUint64(view, 32, true),
      },
    };
  if (tag === 3) return { kind: "ok", value: { stream: atomicsLoad(words, 4) } };
  if (tag !== 1) throw new Error("invalid thread service reply tag");
  const kind = kinds[atomicsLoad(words, 4)];
  if (!kind) throw new Error("invalid thread stat reply");
  const mode = atomicsLoad(words, 5);
  const uid = atomicsLoad(words, STAT_UID_WORD);
  const gid = atomicsLoad(words, STAT_GID_WORD);
  return {
    kind: "ok",
    value: {
      kind,
      ino: readNumber(view, 24),
      nlink: readNumber(view, 32),
      size: readNumber(view, 40),
      atime: dataViewGetBigUint64(view, 48, true),
      mtime: dataViewGetBigUint64(view, 56, true),
      ctime: dataViewGetBigUint64(view, 64, true),
      ...(mode === -1 ? {} : { mode }),
      ...(uid === -1 ? {} : { uid: uid >>> 0, gid: gid >>> 0 }),
    },
  };
}

export class ThreadLane {
  private readonly words: Int32Array;
  private readonly view: DataView;
  private sequence = 0;
  private phase: "idle" | "calling" | "closed" = "idle";
  constructor(
    private readonly lane: ThreadLaneTransfer,
    private readonly checkTerminal: () => void,
  ) {
    this.words = cells(lane.reply);
    this.view = new DataViewConstructor(lane.reply);
  }
  check(): void {
    this.checkTerminal();
    if (this.phase === "closed" || atomicsLoad(this.words, 1))
      throw new Error("thread service lane is retired");
  }
  call(request: ThreadRequest): ThreadResult {
    this.check();
    if (this.phase !== "idle" || this.sequence === MAX_SEQUENCE)
      throw new Error("thread lane is busy or exhausted");
    const sequence = ++this.sequence;
    this.phase = "calling";
    try {
      reflectApply(post, this.lane.port, [{ sequence, request } satisfies LaneMessage]);
      this.wait(sequence);
      return decodeResult(this.words, this.view);
    } finally {
      if (this.phase === "calling") this.phase = "idle";
    }
  }
  close(): void {
    if (this.phase === "closed") return;
    this.phase = "closed";
    reflectApply(closePort, this.lane.port, []);
  }
  private wait(sequence: number): void {
    for (;;) {
      const observed = atomicsLoad(this.words, 0);
      this.check();
      if (observed === sequence) return;
      atomicsWait(this.words, 0, observed);
    }
  }
}

export type ThreadWaitEvent =
  | { kind: "wait-registered"; thread: ThreadKey; registration: CapturedWaitRegistration }
  | { kind: "wait-cleared"; thread: ThreadKey; generation: number };

type OwnedWait =
  | { kind: "parked"; registration: CapturedWaitRegistration; release(): void }
  | { kind: "retained"; registration: CapturedWaitRegistration };

/** Bound to one private guest control route. Retention hooks belong to its aggregate lease. */
export class ThreadWaitOwner {
  private phase: "open" | "draining" | "idle" | "failed" = "open";
  private generation = 0;
  private active: OwnedWait | undefined;
  private timer: ReturnType<typeof setInterval> | undefined;
  private deadline: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly options: Readonly<{
      thread: ThreadKey;
      memory: WebAssembly.Memory;
      waits: Int32Array;
      terminal(): boolean;
      retain(registration: CapturedWaitRegistration): () => void;
      failed(cause: unknown): void;
    }>,
  ) {}

  receive(value: unknown): boolean {
    if (!value || typeof value !== "object" || !("kind" in value)) return false;
    if (!this.matches(value)) return false;
    if (value.kind === "host-idle") {
      this.idle();
      return true;
    }
    if (this.phase === "idle") return false;
    if (value.kind === "wait-cleared") {
      if (!("generation" in value) || !waitGeneration(value.generation)) return false;
      this.clear(value.generation);
      return true;
    }
    if (value.kind !== "wait-registered" || !("registration" in value)) return false;
    const registration = capturedWait(value.registration);
    if (!registration || registration.generation <= this.generation) return false;
    if (this.active) {
      this.fail(new Error("overlapping guest wait registration"));
      return false;
    }
    this.active = { kind: "retained", registration };
    this.generation = registration.generation;
    try {
      this.active = { kind: "parked", registration, release: this.options.retain(registration) };
    } catch (error) {
      this.fail(error);
    }
    if (this.options.terminal()) this.beginTerminal();
    return true;
  }

  beginTerminal(): void {
    if (this.phase === "idle" || !this.options.terminal()) return;
    this.wake();
    if (this.phase !== "open") return;
    this.phase = "draining";
    this.timer = scheduleInterval(() => this.wake(), 10);
    this.deadline = scheduleTimeout(() => {
      this.fail(new Error("guest wait did not reach host-idle before teardown deadline"));
    }, 1000);
  }

  fail(cause: unknown): void {
    this.stopTimers();
    if (this.phase === "idle" || this.phase === "failed") return;
    this.phase = "failed";
    this.options.failed(cause);
  }

  wake(): void {
    if (this.phase === "idle" || !this.options.terminal()) return;
    const current = readWaitRegistration(this.options.waits);
    if (!current) return;
    const buffer = wasmMemoryBuffer(this.options.memory);
    const parked = this.active?.registration;
    if (parked?.generation === current.generation) {
      notifyWait(parked.buffer, parked.address);
      if (parked.buffer === buffer) return;
    }
    notifyWait(buffer, current.address);
  }

  private matches(value: object): boolean {
    if (!("thread" in value) || !value.thread || typeof value.thread !== "object") return false;
    const thread = value.thread;
    return (
      "directory" in thread &&
      thread.directory === this.options.thread.directory &&
      "pid" in thread &&
      thread.pid === this.options.thread.pid &&
      "tid" in thread &&
      thread.tid === this.options.thread.tid
    );
  }

  private clear(generation: number): void {
    if (generation < this.generation) return;
    if (this.active && this.active.registration.generation !== generation) {
      this.fail(new Error("wait clear skipped the parked generation"));
      return;
    }
    this.generation = generation;
    this.releaseActive();
  }

  private idle(): void {
    if (this.phase === "idle") return;
    this.stopTimers();
    this.releaseActive();
    if (!this.active) this.phase = "idle";
  }

  private releaseActive(): void {
    const active = this.active;
    if (!active || active.kind === "retained") return;
    this.active = { kind: "retained", registration: active.registration };
    try {
      active.release();
      this.active = undefined;
    } catch (error) {
      this.fail(error);
    }
  }

  private stopTimers(): void {
    cancelInterval(this.timer);
    cancelTimeout(this.deadline);
    this.timer = undefined;
    this.deadline = undefined;
  }
}

function waitGeneration(value: unknown): value is number {
  return typeof value === "number" && safeInteger(value) && value > 0 && value <= MAX_SEQUENCE;
}
function capturedWait(value: unknown): CapturedWaitRegistration | undefined {
  if (!value || typeof value !== "object") return;
  if (!("generation" in value) || !waitGeneration(value.generation)) return;
  if (!("address" in value) || !unsigned(value.address)) return;
  if (!("width" in value) || (value.width !== 4 && value.width !== 8)) return;
  if (!("buffer" in value) || !isSharedArrayBuffer(value.buffer)) return;
  if (
    value.address % value.width ||
    value.address > sharedArrayBufferByteLength(value.buffer) - value.width
  )
    return;
  return {
    generation: value.generation,
    address: value.address,
    width: value.width,
    buffer: value.buffer,
  };
}
function notifyWait(buffer: ArrayBuffer | SharedArrayBuffer, address: number): void {
  if (!isSharedArrayBuffer(buffer) || address > sharedArrayBufferByteLength(buffer) - 4) return;
  atomicsNotify(new Int32ArrayConstructor(buffer), address / 4);
}
