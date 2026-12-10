import type { CapturedWaitRegistration } from "../interrupt/wait.ts";
import {
  MAX_WAIT_GENERATION,
  readWaitRegistration,
  WAIT_REGISTRATION_WORDS,
  waitGenerationAfter,
} from "../core/control/park-lane.ts";
import { SeekWhence } from "../core/seek-whence.ts";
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
  ThreadOp,
  type CallKey,
  type ThreadKey,
  type ThreadOperation,
  type ThreadResult,
  ThreadResultKind,
} from "./protocol.ts";

/** Lifecycle of one dispatcher serving a thread's lane. */
const ServicePhase = { open: "open", retired: "retired" } as const;
type ServicePhase = (typeof ServicePhase)[keyof typeof ServicePhase];
/** The guest-side lane: at most one call in flight until closed. */
const LanePhase = { idle: "idle", calling: "calling", closed: "closed" } as const;
type LanePhase = (typeof LanePhase)[keyof typeof LanePhase];
/** A wait owner draining its parked registration to idle, or failing. */
const WaitPhase = { open: "open", draining: "draining", idle: "idle", failed: "failed" } as const;
type WaitPhase = (typeof WaitPhase)[keyof typeof WaitPhase];

const post = MessagePort.prototype.postMessage;
const closePort = MessagePort.prototype.close;
const listen = EventTarget.prototype.addEventListener;
const unlisten = EventTarget.prototype.removeEventListener;
const startPort = MessagePort.prototype.start;
const safeInteger = Number.isSafeInteger;
const number = Number;
const bigint = BigInt;
const MAX_SEQUENCE = 0x7fffffff;
/** Int32 cells of a lane's reply buffer; the 64-bit payload follows from byte 24. */
const LaneWord = {
  Sequence: 0,
  Retired: 1,
  Errno: 2,
  Tag: 3,
  First: 4,
  Second: 5,
} as const;
const LaneRetired = { Live: 0, Retired: 1 } as const;
/** Sequence cell value that wakes a parked caller once the lane is retired. */
const RETIRED_SEQUENCE = -1;
/** Reply payload kind stored in `LaneWord.Tag`. */
const ReplyTag = {
  Number: 0,
  Stat: 1,
  FdStat: 2,
  Stream: 3,
  Bigint: 4,
} as const;
/** `LaneWord.Errno` value of a successful reply. */
const NO_ERRNO = 0;
/** `mode` cell value of a stat without a mode. */
const NO_MODE = -1;
// A stat reply ends with three 64-bit times at bytes 48, 56 and 64.
export const THREAD_LANE_BYTES = 72;
export const THREAD_GUEST_CONTROL_LAYOUT = {
  waits: WAIT_REGISTRATION_WORDS * Int32ArrayConstructor.BYTES_PER_ELEMENT,
  signal: THREAD_TERMINAL_SIGNAL_BYTES,
  reply: THREAD_LANE_BYTES,
} as const;
export type ThreadRequest = ThreadOperation | { kind: typeof ThreadOp.Spawn; startArg: number };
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
  let phase: ServicePhase = ServicePhase.open;
  let pending: Promise<void> | undefined;

  function retire(): Promise<void> {
    if (phase === ServicePhase.retired) return pending ?? Promise.resolve();
    phase = ServicePhase.retired;
    atomicsStore(words, LaneWord.Retired, LaneRetired.Retired);
    atomicsStore(words, LaneWord.Sequence, RETIRED_SEQUENCE);
    atomicsNotify(words, LaneWord.Sequence);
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
      if (phase !== ServicePhase.open) return;
      if (options.terminal()) {
        void retire();
        return;
      }
      encodeResult(words, view, result);
      atomicsStore(words, LaneWord.Sequence, message.sequence);
      atomicsNotify(words, LaneWord.Sequence);
    } catch (error) {
      fail(error);
    }
  }
  function receive(event: MessageEvent<unknown>): void {
    if (phase !== ServicePhase.open) return;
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
  if (value.kind === ThreadOp.Spawn) {
    if ("startArg" in value && unsigned(value.startArg))
      return { kind: ThreadOp.Spawn, startArg: value.startArg };
    return;
  }
  if (!("fd" in value) || !unsigned(value.fd)) return;
  const fd = value.fd;
  if (
    value.kind === ThreadOp.Tell ||
    value.kind === ThreadOp.Stat ||
    value.kind === ThreadOp.FdStat ||
    value.kind === ThreadOp.Close
  )
    return { kind: value.kind, fd };
  if (value.kind === ThreadOp.Seek) return parseSeek(value, fd);
  if (value.kind !== ThreadOp.Read && value.kind !== ThreadOp.Write) return;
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
const MIN_I64 = -0x8000_0000_0000_0000n;
const MAX_I64 = 0x7fff_ffff_ffff_ffffn;
function validSeekOffset(value: unknown): value is number | bigint {
  if (typeof value === "number") return safeInteger(value);
  return typeof value === "bigint" && value >= MIN_I64 && value <= MAX_I64;
}
function parseSeek(value: object, fd: number): ThreadOperation | undefined {
  if (!("offset" in value) || !validSeekOffset(value.offset)) return;
  if (
    !("whence" in value) ||
    (value.whence !== SeekWhence.Set &&
      value.whence !== SeekWhence.Current &&
      value.whence !== SeekWhence.End)
  )
    return;
  return { kind: ThreadOp.Seek, fd, offset: value.offset, whence: value.whence };
}

const kinds: readonly FileStat["kind"][] = ["file", "directory", "socket", "symlink"];
function encodeResult(words: Int32Array, view: DataView, result: ThreadResult): void {
  atomicsStore(
    words,
    LaneWord.Errno,
    result.kind === ThreadResultKind.ERROR ? result.errno : NO_ERRNO,
  );
  if (result.kind === ThreadResultKind.ERROR) return;
  if (typeof result.value === "number") {
    atomicsStore(words, LaneWord.Tag, ReplyTag.Number);
    storeNumber(view, 24, result.value);
    return;
  }
  if (typeof result.value === "bigint") {
    if (result.value < 0n || result.value > 0xffff_ffff_ffff_ffffn)
      throw new RangeError("invalid thread service result");
    atomicsStore(words, LaneWord.Tag, ReplyTag.Bigint);
    dataViewSetBigUint64(view, 24, result.value, true);
    return;
  }
  if ("filetype" in result.value) {
    atomicsStore(words, LaneWord.Tag, ReplyTag.FdStat);
    atomicsStore(words, LaneWord.First, result.value.filetype);
    atomicsStore(words, LaneWord.Second, result.value.flags);
    dataViewSetBigUint64(view, 24, result.value.rightsBase, true);
    dataViewSetBigUint64(view, 32, result.value.rightsInheriting, true);
    return;
  }
  if ("stream" in result.value) {
    atomicsStore(words, LaneWord.Tag, ReplyTag.Stream);
    atomicsStore(words, LaneWord.First, result.value.stream);
    return;
  }
  const stat = result.value;
  atomicsStore(words, LaneWord.Tag, ReplyTag.Stat);
  atomicsStore(words, LaneWord.First, kinds.indexOf(stat.kind));
  atomicsStore(words, LaneWord.Second, stat.mode ?? NO_MODE);
  storeNumber(view, 24, stat.ino);
  storeNumber(view, 32, stat.nlink);
  storeNumber(view, 40, stat.size);
  dataViewSetBigUint64(view, 48, stat.atime, true);
  dataViewSetBigUint64(view, 56, stat.mtime, true);
  dataViewSetBigUint64(view, 64, stat.ctime, true);
}
function storeNumber(view: DataView, offset: number, value: number): void {
  if (!safeInteger(value) || value < 0) throw new RangeError("invalid thread service result");
  dataViewSetBigUint64(view, offset, bigint(value), true);
}
function readNumber(view: DataView, offset: number): number {
  return number(dataViewGetBigUint64(view, offset, true));
}
function decodeResult(words: Int32Array, view: DataView): ThreadResult {
  const errno = atomicsLoad(words, LaneWord.Errno);
  if (errno) return { kind: ThreadResultKind.ERROR, errno };
  const tag = atomicsLoad(words, LaneWord.Tag);
  if (tag === ReplyTag.Number) return { kind: ThreadResultKind.OK, value: readNumber(view, 24) };
  if (tag === ReplyTag.Bigint)
    return { kind: ThreadResultKind.OK, value: dataViewGetBigUint64(view, 24, true) };
  if (tag === ReplyTag.FdStat)
    return {
      kind: ThreadResultKind.OK,
      value: {
        filetype: atomicsLoad(words, LaneWord.First),
        flags: atomicsLoad(words, LaneWord.Second),
        rightsBase: dataViewGetBigUint64(view, 24, true),
        rightsInheriting: dataViewGetBigUint64(view, 32, true),
      },
    };
  if (tag === ReplyTag.Stream)
    return { kind: ThreadResultKind.OK, value: { stream: atomicsLoad(words, LaneWord.First) } };
  if (tag !== ReplyTag.Stat) throw new Error("invalid thread service reply tag");
  const kind = kinds[atomicsLoad(words, LaneWord.First)];
  if (!kind) throw new Error("invalid thread stat reply");
  const mode = atomicsLoad(words, LaneWord.Second);
  return {
    kind: ThreadResultKind.OK,
    value: {
      kind,
      ino: readNumber(view, 24),
      nlink: readNumber(view, 32),
      size: readNumber(view, 40),
      atime: dataViewGetBigUint64(view, 48, true),
      mtime: dataViewGetBigUint64(view, 56, true),
      ctime: dataViewGetBigUint64(view, 64, true),
      ...(mode === NO_MODE ? {} : { mode }),
    },
  };
}

export class ThreadLane {
  private readonly words: Int32Array;
  private readonly view: DataView;
  private sequence = 0;
  private phase: LanePhase = LanePhase.idle;
  constructor(
    private readonly lane: ThreadLaneTransfer,
    private readonly checkTerminal: () => void,
  ) {
    this.words = cells(lane.reply);
    this.view = new DataViewConstructor(lane.reply);
  }
  check(): void {
    this.checkTerminal();
    if (
      this.phase === LanePhase.closed ||
      atomicsLoad(this.words, LaneWord.Retired) !== LaneRetired.Live
    )
      throw new Error("thread service lane is retired");
  }
  call(request: ThreadRequest): ThreadResult {
    this.check();
    if (this.phase !== LanePhase.idle || this.sequence === MAX_SEQUENCE)
      throw new Error("thread lane is busy or exhausted");
    const sequence = ++this.sequence;
    this.phase = LanePhase.calling;
    try {
      reflectApply(post, this.lane.port, [{ sequence, request } satisfies LaneMessage]);
      this.wait(sequence);
      return decodeResult(this.words, this.view);
    } finally {
      if (this.phase === LanePhase.calling) this.phase = LanePhase.idle;
    }
  }
  close(): void {
    if (this.phase === LanePhase.closed) return;
    this.phase = LanePhase.closed;
    reflectApply(closePort, this.lane.port, []);
  }
  private wait(sequence: number): void {
    for (;;) {
      const observed = atomicsLoad(this.words, LaneWord.Sequence);
      this.check();
      if (observed === sequence) return;
      atomicsWait(this.words, LaneWord.Sequence, observed);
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
  private phase: WaitPhase = WaitPhase.open;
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
    if (this.phase === WaitPhase.idle) return false;
    if (value.kind === "wait-cleared") {
      if (!("generation" in value) || !waitGeneration(value.generation)) return false;
      this.clear(value.generation);
      return true;
    }
    if (value.kind !== "wait-registered" || !("registration" in value)) return false;
    const registration = capturedWait(value.registration);
    if (!registration || !waitGenerationAfter(registration.generation, this.generation))
      return false;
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
    if (this.phase === WaitPhase.idle || !this.options.terminal()) return;
    this.wake();
    if (this.phase !== WaitPhase.open) return;
    this.phase = WaitPhase.draining;
    this.timer = scheduleInterval(() => this.wake(), 10);
    this.deadline = scheduleTimeout(() => {
      this.fail(new Error("guest wait did not reach host-idle before teardown deadline"));
    }, 1000);
  }

  fail(cause: unknown): void {
    this.stopTimers();
    if (this.phase === WaitPhase.idle || this.phase === WaitPhase.failed) return;
    this.phase = WaitPhase.failed;
    this.options.failed(cause);
  }

  wake(): void {
    if (this.phase === WaitPhase.idle || !this.options.terminal()) return;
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
    if (waitGenerationAfter(this.generation, generation)) return;
    if (this.active && this.active.registration.generation !== generation) {
      this.fail(new Error("wait clear skipped the parked generation"));
      return;
    }
    this.generation = generation;
    this.releaseActive();
  }

  private idle(): void {
    if (this.phase === WaitPhase.idle) return;
    this.stopTimers();
    this.releaseActive();
    if (!this.active) this.phase = WaitPhase.idle;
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
  return (
    typeof value === "number" && safeInteger(value) && value > 0 && value <= MAX_WAIT_GENERATION
  );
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
